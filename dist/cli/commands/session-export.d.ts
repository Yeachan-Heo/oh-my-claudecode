import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionExportOptions extends TranscriptScope {
    format?: string;
    out?: string;
    force?: boolean;
    full?: boolean;
}
export declare function sessionExportCommand(sessionId: string, options: SessionExportOptions, logger?: LoggerLike): Promise<number>;
