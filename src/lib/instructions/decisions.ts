/**
 * Reviewer decisions: the rule ids a person declined in the PR. Kept in .omc/instructions-decisions.json
 * on this machine; plan and propose never offer a declined rule again.
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { atomicWriteJsonSync } from '../atomic-write.js';
import { InstructionsError } from './file.js';

export interface InstructionsDecisions {
  declined: string[];
}

export function decisionsPath(root: string): string {
  return join(root, '.omc', 'instructions-decisions.json');
}

function sortedUnique(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

export function readInstructionsDecisions(root: string): InstructionsDecisions {
  const path = decisionsPath(root);
  if (!existsSync(path)) return { declined: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    throw new InstructionsError(1, `${path} is not valid JSON; fix or remove it`);
  }
  const declined = typeof parsed === 'object' && parsed !== null ? (parsed as { declined?: unknown }).declined : undefined;
  if (!Array.isArray(declined) || !declined.every((id) => typeof id === 'string')) {
    throw new InstructionsError(1, `${path} has an unexpected shape; fix or remove it`);
  }
  return { declined: sortedUnique(declined as string[]) };
}

export function writeInstructionsDecisions(root: string, decisions: InstructionsDecisions): void {
  mkdirSync(join(root, '.omc'), { recursive: true });
  atomicWriteJsonSync(decisionsPath(root), { version: 1, declined: sortedUnique(decisions.declined) });
}

/**
 * The declined ids after a review of the branch. `botIds` are the rules the bot last wrote and `tipIds` the
 * rules on the branch now: a rule whose line a person removed is declined, and a declined rule whose line
 * is back on the branch is accepted again.
 */
export function updateDeclinedFromReview(declined: readonly string[], botIds: readonly string[], tipIds: readonly string[]): string[] {
  const onBranch = new Set(tipIds);
  const removed = botIds.filter((id) => !onBranch.has(id));
  return sortedUnique([...declined.filter((id) => !onBranch.has(id)), ...removed]);
}

/** Declined ids plus `ids`: a closed PR declines the rules it added. */
export function addDeclined(declined: readonly string[], ids: readonly string[]): string[] {
  return sortedUnique([...declined, ...ids]);
}
