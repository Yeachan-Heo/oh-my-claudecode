/**
 * Wiki history files (OMC_WIKI_HISTORY=1).
 *
 * Layout under the wiki directory:
 *   .history/<slug>/<revision>.md   raw bytes of a version that a later write replaced
 *   .history/<slug>/index.jsonl     one row per stored version, oldest first
 *
 * A row holds the revision, the time that revision was recorded, the time the next
 * write replaced it, the operation and request id of that replacing write, and the
 * sha256 of the stored bytes. Beyond HISTORY_RETENTION files, the oldest rows fold into
 * one marker row with no file; reads inside its range report the retention window.
 */
export declare const HISTORY_DIR = ".history";
/** Snapshot files kept per page. Older ones fold into one marker row. */
export declare const HISTORY_RETENTION = 50;
/** True when wiki history is on: OMC_WIKI_HISTORY=1. */
export declare function historyEnabled(): boolean;
export interface HistoryRow {
    revision: number;
    /** When this revision was recorded (its write time) */
    recordedAt: string;
    /** When the next write replaced this revision */
    supersededAt: string;
    /** Operation of the write that replaced this revision */
    op?: string;
    /** Request id of the write that replaced this revision, when given */
    requestId?: string;
    /** sha256 of the stored bytes; absent on a marker row */
    sha256?: string;
    /** Set on the row a merge wrote when it archived the page: the versions of that page end at this row. An undo of that merge clears it. */
    archived?: true;
    /** Set on a marker row: revisions from..to were folded out of the history */
    merged?: {
        from: number;
        to: number;
    };
    /** Set on a marker row: the revisions of the archive rows it folded that no undo has cleared */
    archivedRevisions?: number[];
}
export interface HistorySnapshot {
    revision: number;
    recordedAt: string;
    supersededAt: string;
    op: string;
    requestId?: string;
    /** Set when the replaced version is the last one of a page that a merge archived */
    archived?: boolean;
    /** Exact bytes of the replaced file */
    bytes: Uint8Array;
}
/** Directory name of a page's history. The legacy empty-title name ".md" is kept as is. */
/** True when a page filename has a path part (a separator or ".."), which would leave the history directory. */
export declare function unsafePageFilename(filename: string): boolean;
export declare function historySlug(filename: string): string;
/** Page filename of a history directory name; the inverse of historySlug. */
export declare function filenameFromHistorySlug(slug: string): string;
export declare function historyDirFor(wikiDir: string, filename: string): string;
export declare function sha256Hex(bytes: Uint8Array | string): string;
/**
 * When the current version of a page was recorded: the latest of the creation time, the update time, and the time the
 * last stored version was replaced. A name reused after its page was archived starts after the archived page.
 */
export declare function recordedSince(rows: HistoryRow[], created: string, updated?: string): string;
/** Revision a page takes when its file has none: one past the last stored version. */
export declare function revisionAfterRows(rows: HistoryRow[]): number;
/** Rows of a page's history, oldest first. Empty when the page has no history. */
export declare function readHistoryRows(wikiDir: string, filename: string): HistoryRow[];
/** Exact bytes of a stored version, or null when it is not stored. */
export declare function readSnapshotBytes(wikiDir: string, filename: string, revision: number): Buffer | null;
/**
 * Store a replaced version and its row. MUST be called inside withWikiLock.
 * Keeps at most HISTORY_RETENTION stored versions; the oldest fold into one marker row.
 */
export declare function appendSnapshotUnsafe(wikiDir: string, filename: string, snapshot: HistorySnapshot): void;
/**
 * Lift the archive mark of a merge that an undo has reverted: the stored row of that merge request, or the marker that
 * folded the archived revision. The row stays as the version it was. MUST be called inside withWikiLock.
 */
export declare function unarchiveHistoryUnsafe(wikiDir: string, filename: string, mergeRequestId: string, revision: number): void;
/**
 * Remove the history of the page that holds this name now. Versions archived under the same name by a merge stay:
 * they are the rows up to and including the last archive row. MUST be called inside withWikiLock.
 */
export declare function removeCurrentHistoryUnsafe(wikiDir: string, filename: string): void;
