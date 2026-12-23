/**
 * Push the rules to the instruction branch and open or refresh its PR.
 *
 * The branch is written only by this module, as the bot identity. Every push names the sha of the branch that this
 * run read (`--force-with-lease`), so a commit that someone else pushed in between is never overwritten; the push
 * fails instead. While a PR is open and a person's commit is on the branch, the branch is left as it is and the PR
 * gets one comment. Without an open PR (closed, merged by merge commit, squash or rebase, or never opened), the next
 * run starts the branch again from the base.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { checkInstructionBytes, InstructionsError, instructionBlockIds, refuseClearingBlock } from './file.js';
import { commentOnPr, createPr, editPrBody, listPrComments, listPrs } from './github.js';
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
 * Write `rules` into `target` on the instruction branch and open or refresh its PR. While a PR is open the bot commits
 * on top of the branch. Without one, the branch starts again from the base. A branch that already holds exactly these
 * rules gets its PR opened only when no earlier run opened it and no closed PR went with that head.
 * Throws exit 2 before any push when the base block holds rules and the memory has no rule source (see refuseClearingBlock).
 */
export function proposeInstructions(
  root: string,
  target: string,
  rules: InstructionRule[],
  memoryHoldsRuleSource: boolean,
): ProposeResult {
  if (!hasOrigin(root)) throw new InstructionsError(2, 'no origin remote: the instruction branch is pushed there');

  const base = defaultBranch(root);
  const baseRef = `origin/${base}`;
  fetchBranch(root, base);
  const baseSha = runGit(root, ['rev-parse', baseRef]).stdout.trim();
  const baseContent = checkInstructionBytes(showFile(root, baseRef, target) ?? Buffer.alloc(0));
  refuseClearingBlock(baseContent, memoryHoldsRuleSource);

  const branchExists = fetchInstructionBranch(root);
  const branchRef = `origin/${INSTRUCTIONS_BRANCH}`;
  const readSha = branchExists ? runGit(root, ['rev-parse', branchRef]).stdout.trim() : null;
  const open = listPrs(root, 'open');
  if (open.length > 0 && branchExists && personCommitted(root, baseRef, branchRef)) return handsOff(root, open[0].number);

  const merged = branchExists && isAncestor(root, branchRef, baseRef);
  const onBranch = open.length > 0 && branchExists && !merged;
  const plan = planInstructionFile(baseContent, rules);
  checkInstructionBytes(Buffer.from(plan.after));

  // Without an open PR, a proposal that leaves the base text has nothing to propose: a PR for it would hold an empty diff.
  if (open.length === 0 && plan.after === baseContent) {
    return { status: 'unchanged', message: `Nothing to change in ${target}.` };
  }

  const branchContent = branchExists ? (showFile(root, branchRef, target)?.toString('utf8') ?? '') : null;
  if (onBranch && plan.after === branchContent) {
    return { status: 'unchanged', message: `Nothing to change in ${target}.` };
  }

  const baseIds = new Set(instructionBlockIds(baseContent));
  const body = prBody(instructionBlockIds(plan.after).filter((id) => !baseIds.has(id)));

  if (open.length === 0 && branchExists && !merged && plan.after === branchContent) {
    // The branch already holds these rules and no PR is open. Either the run that pushed it failed to open the PR, or a
    // PR for this exact head was closed or merged; that ends the proposal, so no PR is opened again for it.
    if (listPrs(root, 'closed').some((pr) => pr.headRefOid === readSha)) {
      return { status: 'unchanged', message: `Nothing to change in ${target}.` };
    }
    createPr(root, base, PR_TITLE, body);
    return { status: 'pushed', message: `Opened a PR for ${INSTRUCTIONS_BRANCH}; its rules were pushed before.` };
  }

  const sha = commitAndPush(root, onBranch ? branchRef : baseRef, target, plan.after, baseSha, readSha);

  if (open.length === 0) {
    createPr(root, base, PR_TITLE, body);
    return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and opened a PR.` };
  }
  editPrBody(root, open[0].number, body);
  return { status: 'pushed', message: `Pushed ${INSTRUCTIONS_BRANCH} (${sha}) and updated PR #${open[0].number}.` };
}
