import { type SlackChannel, type SlackFetch, type SlackProgress } from './slack.js';
export interface SlackSourceRecord {
    name: string;
    channels: SlackChannel[];
    backfillDays: number;
    addedAt: string;
    noticeSha256: string;
    membersNotified: true;
}
export declare function slackNotice(input: {
    name: string;
    backfillDays: number;
}): string;
export declare function readSlackSources(file: string): SlackSourceRecord[];
export declare function readSlackProgress(file: string, name: string, addedAt: string): SlackProgress;
export declare function writeSlackProgress(file: string, name: string, addedAt: string, progress: SlackProgress): void;
export interface SlackAddInput {
    name: string;
    channelIds: string[];
    backfillDays: number;
    dryRun: boolean;
    membersNotified: boolean;
    token: string | undefined;
    sourcesFile: string;
    fetch?: SlackFetch;
    now: () => number;
    log: (message: string) => void;
    error: (message: string) => void;
}
/** Returns the exit code: 0 when the notice is printed for a dry run or the source is saved, 1 otherwise. */
export declare function runSlackAdd(input: SlackAddInput): Promise<number>;
