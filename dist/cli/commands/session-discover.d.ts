import { type LoggerLike, type TranscriptScope } from '../../features/session-history-search/transcript.js';
export interface SessionDiscoverOptions extends TranscriptScope {
    session?: string;
    since?: string;
    rtk?: boolean;
    json?: boolean;
}
export declare function sessionDiscoverCommand(options: SessionDiscoverOptions, logger?: LoggerLike): Promise<number>;
