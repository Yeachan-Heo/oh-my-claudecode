/**
 * Append-only log of the recall hook under .omc/state/memory-recall/: shadow rows (what the on mode would inject),
 * read by `omc memory recall-log`.
 */
export interface ShadowRow {
    ts: string;
    session_id: string;
    gate: 'pass' | 'skip';
    /** Ids of the candidates that the on mode would have injected. */
    candidates: string[];
    /** Verdicts of the judge, when one ran: id and verdict. */
    verdicts: Array<{
        id: string;
        verdict: string;
    }>;
    /** Bytes of the context the on mode would have injected. */
    bytes: number;
}
/** A selector run of the async mode that gave no usable answer; no item is injected for it. */
export interface RecallFailedRow {
    ts: string;
    session_id: string;
    event: 'recall_failed';
    reason: string;
}
export declare function shadowPath(root: string): string;
export declare function recallFailedLogPath(root: string): string;
export declare function appendShadow(root: string, row: ShadowRow): void;
export declare function appendRecallFailed(root: string, row: RecallFailedRow): void;
/** The last `count` shadow rows, oldest first. Lines that do not parse are skipped. */
export declare function readShadowTail(root: string, count: number): ShadowRow[];
