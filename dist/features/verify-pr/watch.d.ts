export declare const WATCH_INTERVAL_MS = 120000;
export declare const OWNER_EXIT_CODE = 3;
/** Consecutive failed polls (gh errors) the gate tolerates before it exits with WATCH_FAILED_EXIT_CODE. */
export declare const WATCH_MAX_FAILURES = 5;
export declare const WATCH_FAILED_EXIT_CODE = 4;
export interface WatchState {
    pr: number;
    registrationNonce: string;
    /** Rounds registered with --watch; the next round is seq + 1 for a round that is not registered. */
    seq: number;
    verifiedHeads: string[];
    inFlightHeads: string[];
    deferredHeads: string[];
}
export interface PrFacts {
    state: string;
    headRefOid: string;
}
/** A state body that cannot be used. Polling again reads the same body, so the gate does not retry it. */
export declare class WatchStateError extends Error {
}
/** Shape guard: a state body must carry every field with its type. A body of identity keys only is refused. */
export declare function assertWatchState(value: unknown, pr: number): WatchState;
export declare function loadWatchState(stateDir: string, pr: number): WatchState | undefined;
/** The state for a PR, created on first use. */
export declare function ensureWatchState(stateDir: string, pr: number): WatchState;
/**
 * Registers a round before its prepare: the sequence number grows by one. With the round's head, that head alone is in
 * flight, so the gate neither resyncs it again nor starts another round for it while the round runs. A head that was in
 * flight before is no longer waited for: the registered round replaces it, and completing that old head then fails.
 */
export declare function registerRound(stateDir: string, pr: number, head?: string): WatchState;
/** One poll: decides from the PR facts whether a head needs a round. Returns the line to print, or undefined for silence. */
export declare function pollWatchGate(stateDir: string, pr: number, facts: PrFacts): string | undefined;
/** Marks an in-flight head verified; the deferred head is printed by the next poll. */
export declare function completeHead(stateDir: string, pr: number, head: string): WatchState;
/** Gives back the in-flight heads so the next poll resyncs them; with resetCursor the verified heads are forgotten too. */
export declare function releaseWatch(stateDir: string, pr: number, options?: {
    resetCursor?: boolean;
}): WatchState;
/** Clears the in-flight and deferred heads so the next poll starts the current head afresh. */
export declare function restartWatch(stateDir: string, pr: number): WatchState;
export declare function fetchPrFacts(pr: number, repo: string): PrFacts;
/**
 * The gate loop. Holds the owner lock for its lifetime; a second gate for the same PR gets null from
 * acquireFileLockSync and the caller exits with OWNER_EXIT_CODE. `once` polls a single time (for tests and the skill).
 * A failed poll is reported on stderr and the loop goes on. WATCH_MAX_FAILURES in a row, a failed `once` poll, or a
 * state body of the wrong shape exit with WATCH_FAILED_EXIT_CODE; each of those first prints `stop failed <reason>` on
 * stdout, so a Monitor-driven gate that has died wakes the session.
 */
export declare function runWatchGate(options: {
    stateDir: string;
    pr: number;
    repo: string;
    once?: boolean;
    intervalMs?: number;
    readFacts?: (pr: number, repo: string) => PrFacts;
    print: (line: string) => void;
}): Promise<number>;
