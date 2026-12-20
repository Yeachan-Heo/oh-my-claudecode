/**
 * Push the rules to the instruction branch and open or refresh its PR.
 *
 * The branch is written only by this module, as the bot identity. Every push names the sha of the branch that this
 * run read (`--force-with-lease`), so a commit that someone else pushed in between is never overwritten; the push
 * fails instead. While a person's commit is on the branch and its PR is open, the branch is left as it is and the PR
 * gets one comment. Once that PR is closed or merged (also by squash or rebase), the branch is finished: the next run
 * rebuilds it from the base.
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

/** A person committed to the branch while its PR is open: the PR gets one comment, and the branch is left as it is. */
function handsOff(root: string, number: number): ProposeResult {
  if (!listPrComments(root, number).some((comment) => comment.body.includes(HANDS_OFF_MARKER))) {
    commentOnPr(root, number, HANDS_OFF_NOTE);
  }
  return { status: 'hands-off', message: `${INSTRUCTIONS_BRANCH} has a commit by someone else; left it as it is.` };
}

/**
 * Commit `content` to `target` on top of `startRef` in a separate worktree, as the bot, and push the branch.
 * `readSha` is the sha of the remote branch that this run read, or null when the branch did not exist. The push
 * replaces the remote branch only while it still holds `readSha`; otherwise it fails and nothing is overwritten.
 * Returns the short sha of the new commit.
 */
function commitAndPush(root: string, startRef: string, target: string, content: string, baseSha: string, readSha: string | null): string {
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
    const lease = readSha === null ? [] : [`--force-with-lease=refs/heads/${INSTRUCTIONS_BRANCH}:${readSha}`];
    runGit(worktree, ['push', '--quiet', ...lease, 'origin', `HEAD:refs/heads/${INSTRUCTIONS_BRANCH}`]);
    return sha;
  } finally {
    rmSync(worktree, { recursive: true, force: true });
    runGit(root, ['worktree', 'prune'], { allowFailure: true });
  }
}

/**
 * Write `rules` into `target` on the instruction branch and open or refresh its PR.
 * The content is the base branch's file with the rules block; it is committed on top of the branch when
 * the branch is not yet merged into the base and is not finished (a person's commit with no open PR).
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
  const readSha = branchExists ? runGit(root, ['rev-parse', branchRef]).stdout.trim() : null;
  const open = listPrNumbers(root, 'open');
  const personOnBranch = branchExists && personCommitted(root, baseRef, branchRef);
  if (personOnBranch && open.length > 0) return handsOff(root, open[0]);

  // Without an open PR, a person's commit on the branch belongs to a finished proposal: start again from the base.
  const merged = branchExists && isAncestor(root, branchRef, baseRef);
  const startRef = branchExists && !merged && !personOnBranch ? branchRef : baseRef;
  const plan = planInstructionFile(baseContent, rules);
  checkInstructionBytes(Buffer.from(plan.after));
  const startContent = showFile(root, startRef, target)?.toString('utf8') ?? '';

  const baseIds = new Set(instructionBlockIds(baseContent));
  const body = prBody(instructionBlockIds(plan.after).filter((id) => !baseIds.has(id)));

  if (plan.after === startContent) {
    // The branch already holds these rules. Without an open PR, an earlier run pushed the branch and failed to open
    // its PR, so the PR is opened now. A branch with the base text has nothing to propose.
    if (plan.after === baseContent || open.length > 0) return { status: 'unchanged', message: `Nothing to change in ${target}.` };
    createPr(root, base, PR_TITLE, body);
    return { status: 'pushed', message: `Opened a PR for ${INSTRUCTIONS_BRANCH}; its rules were pushed before.` };
  }

  // Without an open PR, a branch that would end up with the base text has nothing to propose: a PR for it would
  // hold an empty diff (an old, closed proposal that the rules no longer produce).
  if (open.length === 0 && plan.after === baseContent) {
    return { status: 'unchanged', message: `Nothing to change in ${target}.` };
  }

  const sha = commitAndPush(root, startRef, target, plan.after, baseSha, readSha);

  if (open.length === 0) {
    createPr(root, base, PR_TITLE, body);
    return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and opened a PR.` };
  }
  editPrBody(root, open[0], body);
  return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and updated PR #${open[0]}.` };
}
