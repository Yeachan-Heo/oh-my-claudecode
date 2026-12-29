import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionTimelineOptions extends TranscriptScope {
    subagents?: boolean;
    json?: boolean;
}
export declare function sessionTimelineCommand(sessionId: string, options: SessionTimelineOptions, logger?: LoggerLike): Promise<number>;
