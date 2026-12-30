import { type WatchIdentity, type WatchNonEmpty, type WatchObservation, type WatchQueryFailure, type WatchSnapshot } from './snapshots.js';
export type WatchBlockerTier = 'conflict' | 'threads' | 'ci' | 'gate';
export type WatchContribution = {
    readonly kind: 'ready';
    readonly identity: WatchIdentity;
} | {
    readonly kind: 'merged';
    readonly identity: WatchIdentity;
    readonly mergedAt: string;
};
export type WatchStackVerdict = {
    readonly kind: 'blocked';
    readonly tier: WatchBlockerTier;
    readonly target: WatchIdentity;
    readonly reasons: readonly string[];
    readonly failure?: WatchQueryFailure;
} | {
    readonly kind: 'waiting';
    readonly frontier: WatchIdentity;
    readonly reason: 'gates' | 'merge-queue';
    readonly reasons: readonly string[];
} | {
    readonly kind: 'clear';
    readonly prs: WatchNonEmpty<WatchContribution>;
} | {
    readonly kind: 'allMerged';
    readonly prs: WatchNonEmpty<Extract<WatchContribution, {
        kind: 'merged';
    }>>;
};
/** Whole-stack blocker tiers run before any waiting state. Clear never authorizes a merge. */
export declare function selectWatchStackVerdict(snapshots: WatchNonEmpty<WatchSnapshot>, options: {
    readonly nowMs: number;
}): WatchStackVerdict;
export type WatchExitCode = 0 | 2 | 3 | 4 | 5 | 6 | 7;
export interface WatchStatus extends WatchObservation {
    readonly kind: 'STATUS';
    /** Terminal for this invocation, not a persistent watch session. */
    readonly terminal: true;
    readonly reason: 'status-only';
    readonly verdict: WatchStackVerdict;
    readonly exitCode: WatchExitCode;
    readonly mergeAuthorized: false;
    readonly queueComplete: boolean;
}
/** One observation, supplied clock and sequence. This schedules and persists nothing. */
export declare function observeWatchStatus(observation: WatchObservation): WatchStatus;
export declare function queryBackoffSeconds(interval: number, failures: number): number;
