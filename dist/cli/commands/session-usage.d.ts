import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionUsageOptions extends TranscriptScope {
    session?: string;
    since?: string;
    subagents?: boolean;
    json?: boolean;
    cost?: boolean;
}
export declare function sessionUsageCommand(options: SessionUsageOptions, logger?: LoggerLike): Promise<number>;
