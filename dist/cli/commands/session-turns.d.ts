import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionTurnsOptions extends TranscriptScope {
    subagents?: boolean;
    json?: boolean;
}
export declare function sessionTurnsCommand(sessionId: string, options: SessionTurnsOptions, logger?: LoggerLike): Promise<number>;
