/**
 * The state of the review rounds of one pull request, kept at <omc root>/state/review-rounds/pr-<n>.json, with the omc root of
 * the worktree (resolveSessionStateAnchor), so a subdirectory reads the rounds of the repository root. A missing or damaged
 * file counts as no state: the next round is round 1 and no signal runs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { withFileLockSync } from '../../lib/file-lock.js';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';
import {
  REVIEW_PROFILES,
  storedFindingSchema,
  type ReviewProfile,
  type ReviewVerdict,
  type StoredFinding,
} from '../../tools/review-findings-tools.js';
import type { DeferredFinding, ReviewFloor } from './floor.js';

export interface RoundRecord {
  round: number;
  fresh: number;
  floor: ReviewFloor;
  /** The fingerprint of the saved review this round recorded (see reviewFingerprint); a review with the same one is refused. */
  fingerprint: string;
  /** The review profile of the recorded review, when it has one. A profile added later updates the round. */
  profile?: ReviewProfile;
  /** The verdict of this round (roundVerdict): counted from publish, never APPROVE while anything is deferred. */
  verdict: ReviewVerdict;
  /** The findings this round publishes. */
  publish: StoredFinding[];
  /** The findings this round defers, with the axes they carry. */
  deferred: DeferredFinding[];
}

export interface RoundsState {
  schemaVersion: 1;
  pr: number;
  /** The last recorded round; 0 before the first. */
  round: number;
  /** The keys of every finding recorded so far, to tell fresh findings from repeated ones. */
  seenKeys: string[];
  rounds: RoundRecord[];
  flatRounds: number;
  /** True once the auto floor has engaged critical by the volume signal; it never goes back. */
  latched: boolean;
  /** The source diff lines of round 1, the base of the approach signal. */
  src0?: number;
}

const stateSchema = z.object({
  schemaVersion: z.literal(1),
  pr: z.number().int().min(1),
  round: z.number().int().min(0),
  seenKeys: z.array(z.string()),
  rounds: z.array(
    z.object({
      round: z.number().int().min(1),
      fresh: z.number().int().min(0),
      floor: z.enum(['suggestion', 'critical']),
      fingerprint: z.string(),
      profile: z.enum(REVIEW_PROFILES).optional(),
      verdict: z.enum(['APPROVE', 'REQUEST CHANGES', 'COMMENT']),
      publish: z.array(storedFindingSchema),
      deferred: z.array(storedFindingSchema.extend({ tags: z.array(z.string()) })),
    }),
  ),
  flatRounds: z.number().int().min(0),
  latched: z.boolean(),
  src0: z.number().int().min(0).optional(),
});

export function emptyRoundsState(pr: number): RoundsState {
  return { schemaVersion: 1, pr, round: 0, seenKeys: [], rounds: [], flatRounds: 0, latched: false };
}

export function roundsStatePath(pr: number, cwd: string): string {
  return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'state', 'review-rounds', `pr-${pr}.json`);
}

/** The state of a pull request. The flat-round count is clipped to the round number, so a stored count cannot run ahead. */
export function readRoundsState(pr: number, cwd: string): RoundsState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(roundsStatePath(pr, cwd), 'utf8'));
  } catch {
    return emptyRoundsState(pr);
  }
  const result = stateSchema.safeParse(parsed);
  if (!result.success || result.data.pr !== pr) return emptyRoundsState(pr);
  const state = result.data;
  return { ...state, flatRounds: Math.min(state.flatRounds, state.round) };
}

/** Runs fn under the lock of the pull request's state file, so two rounds cannot both take the same number. */
export function withRoundsLock<T>(pr: number, cwd: string, fn: () => T): T {
  return withFileLockSync(`${roundsStatePath(pr, cwd)}.lock`, fn, { timeoutMs: 5000 });
}

export function writeRoundsState(state: RoundsState, cwd: string): void {
  atomicWriteJsonSync(roundsStatePath(state.pr, cwd), state);
}
