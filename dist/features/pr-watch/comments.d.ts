/**
 * PR comments for the watch. Issue comments and review-line comments are read with `since` from a per-endpoint cursor;
 * reviews are read whole (the API has no `since` for them). Every page is read, so nothing hides behind the first 100.
 * The daemon keeps the keys it has handled, so an edit of an already handled comment does not wake the session.
 */
import type { GhRunner } from './gh.js';
import type { PrWatchEvent } from './transitions.js';
/** One comment or review. `key` is the anchor GitHub gives it (issuecomment-<id>, discussion_r<id>, pullrequestreview-<id>). */
export interface PrComment {
    readonly key: string;
    readonly login: string;
    readonly body: string;
    readonly updatedAt: string;
    /** The review state for a review (APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED); undefined for a comment. */
    readonly state?: string;
}
/** Where the next `since` read of each endpoint starts (ISO time). */
export interface CommentCursors {
    readonly issues?: string;
    readonly pulls?: string;
}
export interface CommentRead {
    readonly comments: PrComment[];
    readonly cursors: CommentCursors;
}
export interface PrLocation {
    readonly host: string;
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
}
/** A pause longer than max(10 minutes, 5 cycles) turns the comments into a digest. */
export declare function isGapExceeded(lastPollMs: number | undefined, nowMs: number, cycleMs: number): boolean;
/**
 * Comments and reviews of one PR, oldest first, and the cursors for the next read. Issue and review-line comments are
 * limited to those updated after their cursor. Reviews are all returned (the caller keeps the keys it has handled);
 * a pending review is never shown, and an empty review is shown only when it asks for changes.
 */
export declare function fetchPrComments(pr: PrLocation, cursors: CommentCursors, runner: GhRunner, cwd: string): Promise<CommentRead>;
/**
 * Events for one read. Comments whose key is in postedKeys (the session's own, or already handled) are dropped. A long
 * pause, or more comments than EVENT_LIMIT, gives one digest; otherwise one event lists every new comment.
 */
export declare function commentsEvents(input: {
    readonly number: number;
    readonly comments: readonly PrComment[];
    readonly postedKeys: ReadonlySet<string>;
    readonly gapExceeded: boolean;
}): PrWatchEvent[];
