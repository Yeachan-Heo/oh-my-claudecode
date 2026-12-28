/**
 * The approach signal: an advisory note when a review still has a verdict other than APPROVE after the source diff has
 * grown well beyond round 1. It is not a finding and never changes the verdict. The idea follows qwen-code's review
 * rounds (Apache-2.0); the rule is written for OMC.
 */
import type { ReviewVerdict } from '../../tools/review-findings-tools.js';
/** The source diff of the round must be larger than this many lines to count. */
export declare const APPROACH_MIN_SOURCE_LINES = 100;
/** The source diff must be at least this many times the round-1 diff. */
export declare const APPROACH_GROWTH_FACTOR = 3;
export declare const DEFAULT_APPROACH_ROUNDS = 5;
/** The round from which the signal may speak: OMC_REVIEW_APPROACH_ROUNDS, a positive whole number, default 5. */
export declare function approachRoundsSetting(): number;
export interface ApproachInput {
    verdict: ReviewVerdict;
    round: number;
    approachRounds: number;
    /** The source diff lines of round 1; undefined when no round 1 was recorded. */
    src0: number | undefined;
    srcLines: number;
    /** Findings of this round. A round with none has no defect for the note to point at. */
    findings: number;
}
/** The advisory paragraph, or undefined when the signal does not speak. */
export declare function approachNote(input: ApproachInput): string | undefined;
