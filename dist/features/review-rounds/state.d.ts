import { type ReviewProfile, type ReviewVerdict, type StoredFinding } from '../../tools/review-findings-tools.js';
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
export declare function emptyRoundsState(pr: number): RoundsState;
export declare function roundsStatePath(pr: number, cwd: string): string;
/** The state of a pull request. The flat-round count is clipped to the round number, so a stored count cannot run ahead. */
export declare function readRoundsState(pr: number, cwd: string): RoundsState;
/** Runs fn under the lock of the pull request's state file, so two rounds cannot both take the same number. */
export declare function withRoundsLock<T>(pr: number, cwd: string, fn: () => T): T;
export declare function writeRoundsState(state: RoundsState, cwd: string): void;
