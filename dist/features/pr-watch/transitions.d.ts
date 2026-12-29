/**
 * PR watch transitions: a pure function from the memory of one PR and a fresh facts read to the events it produces.
 * Reads and writes live in gh.ts and daemon.ts; the failing-check verdict is decideWatchVerdict (watch-pr/policy.ts).
 */
/** One check as `gh pr checks --json name,bucket` reports it. */
export interface PrCheck {
    readonly name: string;
    readonly bucket: string;
}
/** One read of a PR: `gh pr view --json ...` fields plus the checks. Enum values are GitHub's (uppercase). */
export interface PrFacts {
    readonly state: string;
    readonly isDraft: boolean;
    readonly mergeable: string;
    readonly mergeStateStatus: string;
    readonly reviewDecision: string;
    readonly headRefOid: string;
    readonly checks: readonly PrCheck[];
}
/** What the watch remembers between reads of one PR. */
export interface PrWatchMemory {
    lastHead?: string;
    lastState?: string;
    conflicting?: boolean;
    ciFiredHead?: string;
}
export type PrWatchEventKind = 'ci_failure' | 'merge_conflict' | 'head_change' | 'state_change' | 'comments';
/** A change for the session. `summary` is the text the session reads; `key` identifies the event. */
export interface PrWatchEvent {
    readonly kind: PrWatchEventKind;
    readonly key: string;
    readonly summary: string;
}
export interface TransitionOptions {
    readonly nowMs: number;
    /** HEAD of the bound clone: a head the session pushed itself is not reported as a change. */
    readonly localHead?: string;
}
/** `memory` holds only the fields of PrWatchMemory: the caller copies them onto the record and nothing else. */
export interface TransitionResult {
    readonly events: PrWatchEvent[];
    readonly memory: PrWatchMemory;
}
/**
 * Compare one read with the memory. Events, in order: head_change, merge_conflict (rising edge only),
 * ci_failure (once per head), state_change (once per state). A PR that is no longer open reports only its state.
 */
export declare function transitionPr(number: number, memory: PrWatchMemory, facts: PrFacts, options: TransitionOptions): TransitionResult;
