import { type ReviewVerdict, type StoredFinding, type StoredReview } from '../../tools/review-findings-tools.js';
import { type ReviewProfile } from './docs-nav.js';
import { type DeferredFinding, type FloorKind, type FloorOption, type ReviewFloor } from './floor.js';
export { readRoundsState, roundsStatePath } from './state.js';
export interface RecordOptions {
    pr: number;
    /** A saved review: the file under .omc/reviews, read and checked before the round is numbered. */
    artifactFile: string;
    /** Changed source lines of this round, tests excluded. */
    srcLines: number;
    floor: FloorOption;
    cwd: string;
}
export interface RecordResult {
    round: number;
    floor: ReviewFloor;
    /** Absent when no round was numbered: an update adds the profile to a recorded round. */
    floorKind?: FloorKind;
    /** True when a profile added to an already recorded review updated that round; no round is numbered then. */
    updated: boolean;
    flatRounds: number;
    /** Findings of this round that no earlier round carried. */
    fresh: number;
    publish: StoredFinding[];
    deferred: DeferredFinding[];
    /** The advisory paragraph of the approach signal. It is not a finding and does not change the verdict. */
    approachNote?: string;
    /** The verdict of this round, counted from publish alone. The saved review keeps its own verdict. */
    verdict: ReviewVerdict;
}
/**
 * The identity of a saved review for the rounds: the head it covers and its findings. The fields that change after the review
 * is saved (updatedAt, reportPath) and the outcomes of a call after fixes are left out. Saving the same review again keeps its
 * fingerprint; a review of a new head, or with other findings, has a new one.
 */
export declare function reviewFingerprint(review: StoredReview): string;
/** Numbers the next round of the pull request, decides its floor, and records what it carried. */
export declare function recordRound(options: RecordOptions): RecordResult;
/** The profile of a saved git diff of the repository at cwd: docs-nav or full. */
export declare function classifyDiffFile(diffFile: string, cwd: string): ReviewProfile;
