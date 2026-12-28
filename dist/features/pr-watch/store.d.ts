/**
 * Per-PR watch records, one JSON file each under the global OMC state root (pr-watch/<owner>__<repo>__<number>.json).
 * The root is global, not per project, because one daemon watches PRs bound to several directories.
 * Every change is a read-modify-write under a lock file, so a hook and the wake script cannot deliver an event twice.
 */
import type { PrWatchEvent, PrWatchMemory } from './transitions.js';
export interface PrWatchBinding {
    readonly cwd: string;
    readonly sessionId?: string;
    readonly role?: string;
}
export interface PrWatchRecord extends PrWatchMemory {
    owner: string;
    repo: string;
    number: number;
    url: string;
    addedAtMs: number;
    binding: PrWatchBinding;
    pending: PrWatchEvent[];
    delivered: PrWatchEvent[];
    commentCursor?: string;
    lastPollMs?: number;
    postedCommentIds: string[];
}
export interface AddWatchInput {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly url: string;
    readonly cwd: string;
    readonly sessionId?: string;
    readonly role?: string;
    readonly nowMs: number;
}
/** The directory of the watch records: pr-watch/ under the global OMC state root. */
export declare function prWatchRoot(): string;
/**
 * Creates the watch for a PR, or rebinds an existing one to this directory and session. The daemon no longer reads a PR it
 * last saw closed or merged, so adding it again forgets that state: the next cycle reads the PR, which may be open again.
 */
export declare function addWatch(input: AddWatchInput, root?: string): PrWatchRecord;
/** Stops watching a PR. Returns false when it was not watched. */
export declare function removeWatch(owner: string, repo: string, number: number, root?: string): boolean;
export declare function readRecord(owner: string, repo: string, number: number, root?: string): PrWatchRecord | undefined;
/** Every watched PR, oldest watch first. */
export declare function listRecords(root?: string): PrWatchRecord[];
/** Changes one record under its lock and returns the stored result. */
export declare function mutateRecord(owner: string, repo: string, number: number, change: (record: PrWatchRecord) => void, root?: string): PrWatchRecord;
/** A byte budget for one claim: the summaries of the taken events, joined by newlines, stay within maxBytes. */
export interface ClaimLimit {
    readonly maxBytes: number;
}
/**
 * Moves the pending events of every PR bound to this directory (and to this session, when bound to one) into delivered,
 * and returns them, oldest first. A second call, or a call from a second process, returns only what was not yet taken.
 * With a limit, events are taken while their summaries fit in maxBytes. The first event is always taken, so an event longer
 * than the limit is not held back forever (the caller shortens it). An event that does not fit stays pending, and so does
 * every event after it, for the next claim.
 */
export declare function claimPending(cwd: string, sessionId: string, root?: string, limit?: ClaimLimit): PrWatchEvent[];
/**
 * Remembers comment keys (issuecomment-<id>, discussion_r<id>) for every PR link in gh output, so the watch skips the
 * session's own comments. Returns how many keys were new.
 */
export declare function recordPostedComments(text: string, root?: string): number;
