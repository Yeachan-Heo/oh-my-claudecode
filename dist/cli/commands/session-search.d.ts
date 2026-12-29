import { type SessionHistorySearchReport } from '../../features/session-history-search/index.js';
export interface SessionSearchCommandOptions {
    limit?: number;
    session?: string;
    /** Only sessions bound to this pull request number (requires OMC_SESSION_PR=1). */
    pr?: number;
    since?: string;
    project?: string;
    workspaceOnly?: boolean;
    includeArchived?: boolean;
    json?: boolean;
    caseSensitive?: boolean;
    context?: number;
    workingDirectory?: string;
}
interface LoggerLike {
    log: (message?: unknown) => void;
}
export declare function formatSessionSearchReport(report: SessionHistorySearchReport): string;
export declare function sessionSearchCommand(query: string, options: SessionSearchCommandOptions, logger?: LoggerLike): Promise<SessionHistorySearchReport>;
export {};
