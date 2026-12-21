import { type WatchIdentity, type WatchNonEmpty, type WatchObservation, type WatchQueryFailure } from './snapshots.js';
import { type WatchStatus } from './stack-policy.js';
export declare class WatchQueryError extends Error {
    readonly failure: WatchQueryFailure;
    constructor(failure: WatchQueryFailure);
}
export interface WatchRunOptions {
    readonly intervalSeconds: number;
    readonly timeoutSeconds: number;
    readonly maxAttempts: number;
    readonly maxQueryFailures: number;
}
export interface WatchRunState {
    readonly targets: WatchNonEmpty<WatchIdentity>;
    readonly mode: WatchObservation['mode'];
    readonly options: WatchRunOptions;
    readonly deadlineMs: number;
    readonly nextObservationAtMs: number;
    readonly attempts: number;
    readonly sequence: number;
    readonly consecutiveFailures: number;
    readonly noChecksSince: readonly {
        readonly identity: WatchIdentity;
        readonly observedAt: string;
    }[];
    readonly finished: boolean;
}
export type WatchRunStep = {
    readonly kind: 'not-due' | 'finished';
    readonly state: WatchRunState;
} | {
    readonly kind: 'observation';
    readonly state: WatchRunState;
    readonly status: WatchStatus;
    readonly done: boolean;
} | {
    readonly kind: 'retry';
    readonly state: WatchRunState;
    readonly failure: WatchQueryFailure;
    readonly retryInSeconds: number;
} | {
    readonly kind: 'blocked';
    readonly state: WatchRunState;
    readonly failure: WatchQueryFailure;
    readonly exitCode: 7;
} | {
    readonly kind: 'timeout';
    readonly state: WatchRunState;
    readonly reason: 'deadline' | 'attempt-limit';
    readonly exitCode: 5;
};
export declare function createWatchRun(targets: WatchNonEmpty<WatchIdentity>, mode: WatchObservation['mode'], nowMs: number, options: WatchRunOptions): WatchRunState;
export interface WatchReadDependencies {
    /** Must return one complete, ordered observation. The host owns query cancellation. */
    readonly reader: (targets: WatchNonEmpty<WatchIdentity>) => Promise<unknown>;
    readonly now: () => number;
}
/** One externally triggered read, never a poll loop. The host owns the next invocation. */
export declare function runWatchStep(state: WatchRunState, dependencies: WatchReadDependencies): Promise<WatchRunStep>;
