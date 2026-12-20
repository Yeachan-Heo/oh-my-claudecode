/**
 * Bring the reviewer decisions up to date from the instruction branch and from the closed PRs.
 *
 * - A rule line the bot wrote and a person removed from the branch is declined; a declined rule whose line
 *   a person put back is accepted again.
 * - A closed PR declines the rules it added. The closed-PR workflow records them in a comment marker
 *   `<!-- omc-instructions:declined id1,id2 -->`; only a comment by the trusted login counts.
 *
 * Follows ClickHouse/loom integrations/instructions-ci/README.md (Apache-2.0), where the same rules are kept
 * by hidden markers that only the workflow's identity may write. No code was copied from it.
 */

import { addDeclined, readInstructionsDecisions, updateDeclinedFromReview, writeInstructionsDecisions, type InstructionsDecisions } from './decisions.js';
import { instructionBlockIds } from './file.js';
import { listPrComments, listPrNumbers, type PrComment } from './github.js';
import { BOT_EMAIL, fetchInstructionBranch, hasOrigin, INSTRUCTIONS_BRANCH, runGit, showFile } from './git.js';

const DECLINED_MARKER = /<!-- omc-instructions:declined ([A-Za-z0-9_,-]*) -->/g;

/** The login whose markers count: OMC_INSTRUCTIONS_BOT, else the default workflow identity. */
export function trustedBotLogin(): string {
  return process.env.OMC_INSTRUCTIONS_BOT?.trim() || 'github-actions';
}

export function declinedIdsFromComments(comments: readonly PrComment[], login: string): string[] {
  const ids: string[] = [];
  for (const comment of comments) {
    if (comment.author.toLowerCase() !== login.toLowerCase()) continue;
    for (const match of comment.body.matchAll(DECLINED_MARKER)) {
      ids.push(...match[1].split(',').filter((id) => id !== ''));
    }
  }
  return ids;
}

/** The newest commit of `ref` made by the bot, or null. */
function lastBotCommit(root: string, ref: string): string | null {
  for (const line of runGit(root, ['log', '--format=%H %ae', ref]).stdout.split('\n')) {
    const [sha, email] = line.split(' ');
    if (email === BOT_EMAIL) return sha;
  }
  return null;
}

/**
 * The reviewer decisions for `target` as of now, written to .omc when they changed. Without an origin
 * there is no branch and no PR, so the stored decisions are returned as they are.
 */
export function syncInstructionDecisions(root: string, target: string): InstructionsDecisions {
  const stored = readInstructionsDecisions(root);
  if (!hasOrigin(root)) return stored;

  // Closed PRs first, then the branch review: a closed PR's marker is permanent, so a line a person put back on the
  // branch must win over it. Reversing the order would decline that rule again on every sync.
  let declined = stored.declined;
  for (const number of listPrNumbers(root, 'closed')) {
    declined = addDeclined(declined, declinedIdsFromComments(listPrComments(root, number), trustedBotLogin()));
  }
  if (fetchInstructionBranch(root)) {
    const branchRef = `origin/${INSTRUCTIONS_BRANCH}`;
    const tipIds = instructionBlockIds(showFile(root, branchRef, target)?.toString('utf8') ?? '');
    const botCommit = lastBotCommit(root, branchRef);
    const botIds = botCommit ? instructionBlockIds(showFile(root, botCommit, target)?.toString('utf8') ?? '') : [];
    declined = updateDeclinedFromReview(declined, botIds, tipIds);
  }

  const next: InstructionsDecisions = { declined };
  if (next.declined.join('\n') !== stored.declined.join('\n')) writeInstructionsDecisions(root, next);
  return next;
}
