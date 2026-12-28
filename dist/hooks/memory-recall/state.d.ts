/**
 * Per-session state of the recall hook: the items injected in the last turns (dedupe, reminders, summary),
 * the last seen candidates (hints), and the judge breaker and hint budget. One JSON file per session.
 */
/** Items injected in the last this many turns are not injected again. */
export declare const DEDUPE_TURNS = 8;
export interface InjectedRecord {
    /** Turn number of the last injection. */
    turn: number;
    /** sha256 of the text injected, for the change reminder. */
    sha256: string;
    /** The text as it was injected, up to 220 characters. */
    preview: string;
}
export interface RecallState {
    turn: number;
    /** Approved items injected in the last turns: dedupe, reminders and the pre-compaction list. */
    injected: Record<string, InjectedRecord>;
    /** Wiki hits the judge or the reranker chose, injected in the last turns: dedupe and the pre-compaction list only. */
    freeInjected: Record<string, InjectedRecord>;
    /** sha256 of each candidate at the last turn, for the hint. */
    seen: Record<string, string>;
    seenReady: boolean;
    judgeTimeouts: number;
    judgeOffUntil: number;
    /** Epoch ms of accepted hints, the last ten minutes only. */
    hintTimes: number[];
}
export declare function emptyState(): RecallState;
/** The stored state, or an empty one when the file is missing or unreadable. */
export declare function readState(root: string, sessionId: string): RecallState;
export declare function writeState(root: string, sessionId: string, state: RecallState): void;
/**
 * Lets the items injected so far be injected again after a compaction removed them: the records leave the dedupe
 * window. They stay, so a later change or removal of such an item is still reported, and the summary still lists it.
 */
export declare function expireDedupe(root: string, sessionId: string): void;
