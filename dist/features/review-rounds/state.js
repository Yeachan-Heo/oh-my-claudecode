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
import { REVIEW_PROFILES, storedFindingSchema, } from '../../tools/review-findings-tools.js';
const stateSchema = z.object({
    schemaVersion: z.literal(1),
    pr: z.number().int().min(1),
    round: z.number().int().min(0),
    seenKeys: z.array(z.string()),
    rounds: z.array(z.object({
        round: z.number().int().min(1),
        fresh: z.number().int().min(0),
        floor: z.enum(['suggestion', 'critical']),
        fingerprint: z.string(),
        profile: z.enum(REVIEW_PROFILES).optional(),
        verdict: z.enum(['APPROVE', 'REQUEST CHANGES', 'COMMENT']),
        publish: z.array(storedFindingSchema),
        deferred: z.array(storedFindingSchema.extend({ tags: z.array(z.string()) })),
    })),
    flatRounds: z.number().int().min(0),
    latched: z.boolean(),
    src0: z.number().int().min(0).optional(),
});
export function emptyRoundsState(pr) {
    return { schemaVersion: 1, pr, round: 0, seenKeys: [], rounds: [], flatRounds: 0, latched: false };
}
export function roundsStatePath(pr, cwd) {
    return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'state', 'review-rounds', `pr-${pr}.json`);
}
/** The state of a pull request. The flat-round count is clipped to the round number, so a stored count cannot run ahead. */
export function readRoundsState(pr, cwd) {
    let parsed;
    try {
        parsed = JSON.parse(readFileSync(roundsStatePath(pr, cwd), 'utf8'));
    }
    catch {
        return emptyRoundsState(pr);
    }
    const result = stateSchema.safeParse(parsed);
    if (!result.success || result.data.pr !== pr)
        return emptyRoundsState(pr);
    const state = result.data;
    return { ...state, flatRounds: Math.min(state.flatRounds, state.round) };
}
/** Runs fn under the lock of the pull request's state file, so two rounds cannot both take the same number. */
export function withRoundsLock(pr, cwd, fn) {
    return withFileLockSync(`${roundsStatePath(pr, cwd)}.lock`, fn, { timeoutMs: 5000 });
}
export function writeRoundsState(state, cwd) {
    atomicWriteJsonSync(roundsStatePath(state.pr, cwd), state);
}
