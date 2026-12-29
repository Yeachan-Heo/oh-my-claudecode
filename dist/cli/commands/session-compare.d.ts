import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionCompareOptions extends TranscriptScope {
    subagents?: boolean;
    json?: boolean;
}
export declare function sessionCompareCommand(idA: string, idB: string, options: SessionCompareOptions, logger?: LoggerLike): Promise<number>;
