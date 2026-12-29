/**
 * The memory inbox: candidates captured from the user's words (OMC_MEMORY_CAPTURE=1) that wait for the owner's review.
 * The file is .omc/memory/inbox.jsonl, one JSON row per line. Nothing here writes to a trusted store.
 */
export interface InboxRow {
    id: string;
    /** ISO time the candidate was captured. */
    time: string;
    session: string;
    text: string;
    /** The text the trigger matched. */
    trigger: string;
    status: 'candidate';
}
export declare function inboxPathOf(root: string): string;
/** Runs fn while the inbox is locked, so a capture and a review never interleave. */
export declare function withInboxLock<T>(root: string, fn: () => T | Promise<T>): Promise<T>;
/** The rows of the inbox. A line that does not parse, or a row without a string id and text, is skipped. */
export declare function readInbox(root: string): InboxRow[];
/** Replaces the inbox with `rows`. Call it under withInboxLock. */
export declare function writeInbox(root: string, rows: InboxRow[]): void;
/** Adds rows at the end of the inbox. Call it under withInboxLock. */
export declare function appendInboxRows(root: string, rows: InboxRow[]): void;
/** The form in which two candidate texts are compared: Unicode form, case and spacing do not make a new candidate. */
export declare function normalizedText(text: string): string;
/** The id of a candidate: the same text always has the same id. */
export declare function candidateIdOf(text: string): string;
