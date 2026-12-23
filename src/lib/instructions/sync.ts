/**
 * Bring the reviewer decisions up to date from the instruction branch and from the closed PRs.
 *
 * - A rule line the bot wrote and a person removed from the branch is declined; it is accepted again once its line is
 *   back on the branch.
 * - A closed PR declines the rules it added. The closed-PR workflow records them in a comment marker
 *   `<!-- omc-instructions:declined id1,id2 -->`; only a comment by the trusted login counts. The decline holds while
 *   the rule's line is the one the bot wrote. Once a person writes that line on the branch (adds or edits it), the rule
 *   is accepted again. Closing a PR leaves its branch as it is, so the bot's own lines do not end the decline.
 * - A rule whose line the committed instruction file already holds was merged, so it is accepted; this holds also once
 *   its branch is deleted after the merge.
 *
 * Follows ClickHouse/loom integrations/instructions-ci/README.md (Apache-2.0), where the same rules are kept
 * by hidden markers that only the workflow's identity may write. No code was copied from it.
 */

import { addDeclined, readInstructionsDecisions, updateRemoved, writeInstructionsDecisions, type InstructionsDecisions } from './decisions.js';
import { blockBounds, instructionBlockIds, ruleIdOfLine } from './file.js';
import { listPrComments, listPrs, type PrComment } from './github.js';
import { BOT_EMAIL, blameLines, fetchInstructionBranch, hasOrigin, INSTRUCTIONS_BRANCH, runGit, showFile } from './git.js';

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
 * The rule ids whose block line a person (not the bot) last wrote on the branch. Blame names the commit that wrote
 * each line now, so a line the bot wrote and nobody has touched since is not in the set.
 */
function personWrittenIds(root: string, branchRef: string, target: string, tip: string): Set<string> {
  const ids = new Set<string>();
  const bounds = blockBounds(tip.split('\n'));
  if (!bounds) return ids;
  blameLines(root, branchRef, target).forEach((line, index) => {
    if (index <= bounds.start || index >= bounds.end || line.authorMail === `<${BOT_EMAIL}>`) return;
    const id = ruleIdOfLine(line.text);
    if (id !== null) ids.add(id);
  });
  return ids;
}

/**
 * The reviewer decisions for `target` as of now, written to .omc when they changed. Without an origin
 * there is no branch and no PR, so the stored decisions are returned as they are.
 */
export function syncInstructionDecisions(root: string, target: string): InstructionsDecisions {
  const stored = readInstructionsDecisions(root);
  if (!hasOrigin(root)) return stored;

  let closed: string[] = [];
  for (const pr of listPrs(root, 'closed')) {
    closed = addDeclined(closed, declinedIdsFromComments(listPrComments(root, pr.number), trustedBotLogin()));
  }

  const merged = new Set(instructionBlockIds(showFile(root, 'HEAD', target)?.toString('utf8') ?? ''));
  closed = closed.filter((id) => !merged.has(id));

  let removed = stored.removed;
  if (fetchInstructionBranch(root)) {
    const branchRef = `origin/${INSTRUCTIONS_BRANCH}`;
    const tip = showFile(root, branchRef, target)?.toString('utf8') ?? '';
    const tipIds = instructionBlockIds(tip);
    const botCommit = lastBotCommit(root, branchRef);
    const botIds = botCommit ? instructionBlockIds(showFile(root, botCommit, target)?.toString('utf8') ?? '') : [];
    removed = updateRemoved(removed, botIds, tipIds);
    const written = personWrittenIds(root, branchRef, target, tip);
    closed = closed.filter((id) => !written.has(id));
  }

  const next: InstructionsDecisions = { declined: addDeclined(removed, closed), removed };
  if (next.declined.join('\n') !== stored.declined.join('\n') || next.removed.join('\n') !== stored.removed.join('\n')) {
    writeInstructionsDecisions(root, next);
  }
  return next;
}
