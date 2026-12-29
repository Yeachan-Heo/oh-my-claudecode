import { type PublishEntry, type PublishSinkName } from './queue.js';
/** Retries after the first attempt of one entry. */
export declare const PUBLISH_MAX_RETRIES = 5;
/** First wait before a retry, doubled on each attempt. */
export declare const PUBLISH_BASE_BACKOFF_MS = 1000;
/** Ceiling on one backoff wait. */
export declare const PUBLISH_MAX_BACKOFF_MS = 60000;
/** A Retry-After hint is honored up to this, then clamped. */
export declare const PUBLISH_MAX_RETRY_AFTER_MS: number;
export type PublishResult = {
    kind: 'done';
} | {
    kind: 'skip';
    reason: string;
} | {
    kind: 'retry';
    reason: string;
    retryAfterMs?: number;
} | {
    kind: 'stop';
    reason: string;
};
/**
 * Records a sink's progress on an entry in its queue file at once, so a pass that dies in the middle leaves the progress for the next pass.
 * Only the fields of the patch change; a patch value of undefined removes the field.
 */
export type PublishProgress = (patch: {
    notionPage?: string;
}) => void;
export interface PublishSink {
    readonly name: PublishSinkName;
    /** `progress` is given by the drain; a call without it keeps nothing between attempts. */
    publish(entry: PublishEntry, progress?: PublishProgress): Promise<PublishResult>;
}
export interface DrainOptions {
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    maxRetries?: number;
}
export interface DrainReport {
    published: number;
    skipped: number;
    /** A sink that stopped, with the reason. Its entries stay queued. */
    stopped: Partial<Record<PublishSinkName, string>>;
}
/** Publishes the queued entries with the given sinks. An entry leaves the queue once no sink still names it. */
export declare function drainPublishQueue(project: string, sinks: PublishSink[], options?: DrainOptions): Promise<DrainReport>;
