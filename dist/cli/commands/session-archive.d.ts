export interface LoggerLike {
    log: (message?: unknown) => void;
    error: (message?: unknown) => void;
}
export interface SessionArchiveOptions {
    olderThan?: string;
    allClosed?: boolean;
    move?: boolean;
}
export interface SessionArchivedOptions {
    json?: boolean;
    query?: string;
    sort?: string;
}
export interface SessionPruneOptions {
    keepDays: number;
    maxEntries: number;
    dryRun?: boolean;
    yes?: boolean;
}
/** `omc session archive`: copies transcripts into the archive. Returns the process exit code. */
export declare function sessionArchiveCommand(ids: string[], options: SessionArchiveOptions, logger?: LoggerLike): number;
/** `omc session archived`: lists the archive, newest first. */
export declare function sessionArchivedCommand(options: SessionArchivedOptions, logger?: LoggerLike): number;
/** `omc session restore <id>`: puts an archived transcript back after its SHA-256 check. */
export declare function sessionRestoreCommand(sessionId: string, options: {
    force?: boolean;
}, logger?: LoggerLike): number;
/** `omc session open <id>`: unpacks an archived transcript and prints the resume command for it. */
export declare function sessionOpenCommand(sessionId: string, logger?: LoggerLike): number;
/** `omc session prune`: deletes archives outside the keep window; the newest `maxEntries` stay. */
export declare function sessionPruneCommand(options: SessionPruneOptions, logger?: LoggerLike): number;
