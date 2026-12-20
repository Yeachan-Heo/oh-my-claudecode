/**
 * Push the rules to the instruction branch and open or refresh its PR.
 *
 * The branch is written only by this module, as the bot identity. It never force-pushes. When a person
 * committed to it, the branch is left as it is; an open PR of the branch gets one comment.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkInstructionBytes, InstructionsError, instructionBlockIds } from './file.js';
import { commentOnPr, createPr, editPrBody, listPrComments, listPrNumbers } from './github.js';
import {
  BOT_ENV,
  BOT_EMAIL,
  defaultBranch,
  fetchBranch,
  fetchInstructionBranch,
  hasOrigin,
  INSTRUCTIONS_BRANCH,
  isAncestor,
  runGit,
  showFile,
} from './git.js';
import { planInstructionFile } from './plan.js';
import type { InstructionRule } from './rules.js';

export interface ProposeResult {
  status: 'pushed' | 'unchanged' | 'hands-off';
  message: string;
}

export const HANDS_OFF_MARKER = '<!-- omc-instructions:hands-off -->';
const HANDS_OFF_NOTE = `Edited by a person, so omc instructions will not rewrite this branch. Merge or close this PR.\n\n${HANDS_OFF_MARKER}`;
const PR_TITLE = 'chore(instructions): sync rules from project memory';
const COMMIT_SUBJECT = 'chore(instructions): sync rules from project memory';

/** The PR body. The marker lists only the ids this PR adds to the base, so closing the PR declines just those rules. */
function prBody(addedIds: string[]): string {
  const lines = [
    'Rules from the project memory of the machine that ran `omc instructions propose`.',
    'Delete a rule line to decline that rule. Closing this PR declines the rules it added.',
  ];
  if (addedIds.length > 0) lines.push('', `<!-- omc-instructions:rules ${addedIds.join(',')} -->`);
  return lines.join('\n');
}

/** Whether a person (not the bot) committed to the branch since the base. Merge commits are not a person's. */
function personCommitted(root: string, baseRef: string, branchRef: string): boolean {
  const emails = runGit(root, ['log', '--no-merges', '--format=%ae', `${baseRef}..${branchRef}`]).stdout;
  return emails.split('\n').some((email) => email.trim() !== '' && email.trim() !== BOT_EMAIL);
}

/**
 * The branch has a person's commit. With an open PR, the PR gets one comment. Without one, the branch is finished
 * (closed or merged, possibly squashed), so the message names the one remedy that omc does not take by itself.
 */
function handsOff(root: string): ProposeResult {
  const [number] = listPrNumbers(root, 'open');
  if (number === undefined) {
    return {
      status: 'hands-off',
      message: `${INSTRUCTIONS_BRANCH} has a commit by someone else and no open PR; left it as it is. Delete ${INSTRUCTIONS_BRANCH} on origin to let omc start again.`,
    };
  }
  if (!listPrComments(root, number).some((comment) => comment.body.includes(HANDS_OFF_MARKER))) {
    commentOnPr(root, number, HANDS_OFF_NOTE);
  }
  return { status: 'hands-off', message: `${INSTRUCTIONS_BRANCH} has a commit by someone else; left it as it is.` };
}

/**
 * Commit `content` to `target` on top of `startRef` in a separate worktree, as the bot, and push the branch.
 * No force: a push that is not a fast-forward fails. Returns the short sha of the new commit.
 */
function commitAndPush(root: string, startRef: string, target: string, content: string, baseSha: string): string {
  const worktree = mkdtempSync(join(tmpdir(), 'omc-instructions-'));
  try {
    runGit(root, ['worktree', 'add', '--quiet', '-B', INSTRUCTIONS_BRANCH, worktree, startRef]);
    writeFileSync(join(worktree, target), content);
    runGit(worktree, ['add', '--', target]);
    runGit(
      worktree,
      ['-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', COMMIT_SUBJECT, '-m', `OMC-Instructions: plan ${baseSha}`],
      { env: BOT_ENV },
    );
    const sha = runGit(worktree, ['rev-parse', '--short', 'HEAD']).stdout.trim();
    runGit(worktree, ['push', '--quiet', 'origin', `HEAD:refs/heads/${INSTRUCTIONS_BRANCH}`]);
    return sha;
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    runGit(root, ['worktree', 'prune'], { allowFailure: true });
  }
}

/**
 * Write `rules` into `target` on the instruction branch and open or refresh its PR.
 * The content is the base branch's file with the rules block; it is committed on top of the branch when
 * the branch is not yet merged into the base.
 */
export function proposeInstructions(root: string, target: string, rules: InstructionRule[]): ProposeResult {
  if (!hasOrigin(root)) throw new InstructionsError(2, 'no origin remote: the instruction branch is pushed there');

  const base = defaultBranch(root);
  const baseRef = `origin/${base}`;
  fetchBranch(root, base);
  const baseSha = runGit(root, ['rev-parse', baseRef]).stdout.trim();
  const baseContent = checkInstructionBytes(showFile(root, baseRef, target) ?? Buffer.alloc(0));

  const branchExists = fetchInstructionBranch(root);
  const branchRef = `origin/${INSTRUCTIONS_BRANCH}`;
  if (branchExists && personCommitted(root, baseRef, branchRef)) return handsOff(root);

  const merged = branchExists && isAncestor(root, branchRef, baseRef);
  const startRef = branchExists && !merged ? branchRef : baseRef;
  const plan = planInstructionFile(baseContent, rules);
  checkInstructionBytes(Buffer.from(plan.after));
  if (plan.after === (showFile(root, startRef, target)?.toString('utf8') ?? '')) {
    return { status: 'unchanged', message: `Nothing to change in ${target}.` };
  }

  // Without an open PR, a branch that would end up with the base text has nothing to propose: a PR for it would
  // hold an empty diff (an old, closed proposal that the rules no longer produce).
  const open = listPrNumbers(root, 'open');
  if (open.length === 0 && plan.after === baseContent) {
    return { status: 'unchanged', message: `Nothing to change in ${target}.` };
  }

  const sha = commitAndPush(root, startRef, target, plan.after, baseSha);

  const baseIds = new Set(instructionBlockIds(baseContent));
  const body = prBody(instructionBlockIds(plan.after).filter((id) => !baseIds.has(id)));
  if (open.length === 0) {
    createPr(root, base, PR_TITLE, body);
    return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and opened a PR.` };
  }
  editPrBody(root, open[0], body);
  return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and updated PR #${open[0]}.` };
}
