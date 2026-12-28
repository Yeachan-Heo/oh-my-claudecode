/**
 * PR comments for the watch: reads the issue and review comments newer than a cursor, and turns them into one event per
 * cycle. After a long pause, or when there are more comments than one event carries, they become one digest instead.
 */
import type { GhRunner } from './gh.js';
import type { PrWatchEvent } from './transitions.js';
/** One comment. `key` is the anchor GitHub gives it (issuecomment-<id> or discussion_r<id>), shared by both endpoints. */
export interface PrComment {
    readonly key: string;
    readonly login: string;
    readonly body: string;
    readonly updatedAt: string;
}
/** A pause longer than max(10 minutes, 5 cycles) turns the comments into a digest. */
export declare function isGapExceeded(lastPollMs: number | undefined, nowMs: number, cycleMs: number): boolean;
/**
 * Comments of a PR updated after the cursor (ISO time), oldest first. Both the conversation and the review comments are read,
 * every page of each; a comment listed twice is kept once.
 */
export declare function fetchPrComments(owner: string, repo: string, number: number, cursor: string | undefined, runner: GhRunner, cwd: string): Promise<PrComment[]>;
/** The newest update time among the comments, or undefined when there are none. */
export declare function newestUpdate(comments: readonly PrComment[]): string | undefined;
/**
 * Events for one read. Comments the session posted itself (postedKeys) are dropped. A long pause, or more comments than
 * EVENT_LIMIT, gives one digest; otherwise one event lists every new comment.
 */
export declare function commentsEvents(input: {
    readonly number: number;
    readonly comments: readonly PrComment[];
    readonly postedKeys: ReadonlySet<string>;
    readonly gapExceeded: boolean;
}): PrWatchEvent[];
