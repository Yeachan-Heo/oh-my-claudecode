/**
 * The severity floor of a review round: which findings are published now and which are deferred, and when the auto
 * floor turns critical. The idea of early floors follows qwen-code's review rounds (Apache-2.0); the rules are written for OMC.
 */
import { type ReviewProfile, type ReviewVerdict, type StoredFinding } from '../../tools/review-findings-tools.js';
export type FloorOption = 'auto' | 'suggestion' | 'critical';
export type ReviewFloor = 'suggestion' | 'critical';
export type FloorKind = 'explicit' | 'auto' | 'auto-round-6' | 'auto-signaled';
/** From this round the auto floor is critical unless a volume signal engaged it earlier. */
export declare const AUTO_CRITICAL_ROUND = 6;
/** The volume signal compares each round with the previous one from this round on. */
export declare const VOLUME_SIGNAL_FROM_ROUND = 3;
/** Flat rounds in a row that engage the critical floor. */
export declare const FLAT_STREAK_TO_ENGAGE = 2;
/** The value of --severity-floor: auto, suggestion or critical. */
export declare function parseFloorOption(value: string): FloorOption;
export interface FloorInput {
    option: FloorOption;
    round: number;
    /** Findings of this round that no earlier round carried. */
    fresh: number;
    flatRounds: number;
    latched: boolean;
    previous?: {
        fresh: number;
        floor: ReviewFloor;
    };
}
export interface FloorDecision {
    floor: ReviewFloor;
    kind: FloorKind;
    flatRounds: number;
    latched: boolean;
}
/**
 * The floor of a round. An explicit option always wins and turns the early floor off. The auto floor stays at suggestion
 * until the volume signal engages it (two flat rounds in a row, latched), or until round 6 without a signal.
 */
export declare function decideFloor(input: FloorInput): FloorDecision;
export interface DeferredFinding extends StoredFinding {
    /** The axes the finding carries (direction, then baseline), shown next to the deferred finding. */
    tags: string[];
}
export interface Partition {
    publish: StoredFinding[];
    deferred: DeferredFinding[];
}
/**
 * The verdict of a round, counted from what it publishes. A round that defers anything is never APPROVE: with nothing
 * published, or a clean publish, it is COMMENT. REQUEST CHANGES needs a published blocking finding.
 */
export declare function roundVerdict(publish: readonly StoredFinding[], deferred: readonly StoredFinding[], profile?: ReviewProfile): ReviewVerdict;
/**
 * The critical floor publishes CRITICAL and HIGH findings and defers MEDIUM and LOW ones. A blocking finding that is
 * fails-closed and new-surface is deferred too. The suggestion floor publishes everything.
 */
export declare function partitionFindings(findings: readonly StoredFinding[], floor: ReviewFloor): Partition;
