/**
 * Reviewer decisions: the rule ids a person declined. Kept in the omc state of this machine (.omc/, or OMC_STATE_DIR
 * when it is set), one file per repository, so they outlive a worktree. plan and propose never offer a declined rule.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { blacklistRootOf } from '../memory-guard/blacklist.js';
import { resolveOmcPath } from '../worktree-paths.js';
import { InstructionsError } from './file.js';

export interface InstructionsDecisions {
  /** Every declined rule id: the removed ones and the ones a closed PR declined. */
  declined: string[];
  /** The ids declined because a person removed their line from the branch. */
  removed: string[];
}

/**
 * The decisions file of the repository at `root`. A workspace keeps several repositories under one .omc, and the
 * declines of each come from its own branch and PRs, so the file name carries a hash of the repository path. The path
 * is the main worktree's (blacklistRootOf), so a linked worktree reads and writes the same file as the main one.
 */
export function decisionsPath(root: string): string {
  const shared = blacklistRootOf(root);
  const key = createHash('sha256').update(resolve(shared)).digest('hex').slice(0, 16);
  return resolveOmcPath(`instructions-decisions-${key}.json`, shared);
}

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((id) => typeof id === 'string') ? (value as string[]) : null;
}

export function readInstructionsDecisions(root: string): InstructionsDecisions {
  const path = decisionsPath(root);
  if (!existsSync(path)) return { declined: [], removed: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new InstructionsError(1, `${path} is not valid JSON; fix or remove it`);
  }
  const record: { declined?: unknown; removed?: unknown } =
    typeof parsed === 'object' && parsed !== null ? (parsed as { declined?: unknown; removed?: unknown }) : {};
  const declined = stringList(record.declined);
  const removed = stringList(record.removed);
  if (declined === null || removed === null) {
    throw new InstructionsError(1, `${path} has an unexpected shape; fix or remove it`);
  }
  return { declined: sortedUnique(declined), removed: sortedUnique(removed) };
}

export function writeInstructionsDecisions(root: string, decisions: InstructionsDecisions): void {
  const path = decisionsPath(root);
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteJsonSync(path, {
    version: 2,
    declined: sortedUnique(decisions.declined),
    removed: sortedUnique(decisions.removed),
  });
}

/**
 * The removed ids after a review of the branch. `botIds` are the rules the bot last wrote and `tipIds` the rules on
 * the branch now: a rule whose line a person removed is declined, and it stops being declined once its line is back
 * on the branch.
 */
export function updateRemoved(removed: readonly string[], botIds: readonly string[], tipIds: readonly string[]): string[] {
  const onBranch = new Set(tipIds);
  return sortedUnique([...removed, ...botIds].filter((id) => !onBranch.has(id)));
}

/** Declined ids plus `ids`. */
export function addDeclined(declined: readonly string[], ids: readonly string[]): string[] {
  return sortedUnique([...declined, ...ids]);
}
