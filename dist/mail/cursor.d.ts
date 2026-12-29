import type { EmailEnvelope } from '../mcp/sources/email-message.js';
export declare const SEEN_LIMIT = 200;
export interface MailCursor {
    /** Highest UID handled. */
    lastUid: number;
}
export interface PollPlan {
    /** The cursor before the fresh mail is handled. Differs from the stored one after a first poll or a reset. */
    base: MailCursor;
    /** UIDs above the cursor, oldest first. */
    fresh: number[];
    /** True when the newest UID fell below the stored cursor and the cursor was moved down without delivering. */
    renumbered: boolean;
}
/** The first poll of an account without a cursor and without the project's state file looks back this far, in minutes. */
export declare const FIRST_POLL_WINDOW_MINUTES = 60;
/**
 * Without a stored cursor, `notBeforeMs` is the lower bound of the first poll: mail sent before it is not delivered, and mail
 * with no readable date counts as old. The cursor then stands just below the oldest mail that is delivered, or on the newest
 * UID when none is. Without `notBeforeMs` a first poll delivers nothing.
 */
export declare function planPoll(envelopes: readonly EmailEnvelope[], stored: MailCursor | undefined, notBeforeMs?: number): PollPlan;
export declare function cursorFile(stateDir: string, account: string): string;
export declare function handledFile(stateDir: string, account: string): string;
export declare function pendingFile(stateDir: string, account: string): string;
/** A pushed message as the relay posted it. Without `raw` the mail is built from the other fields. */
export interface PendingPush {
    id: string;
    from: string;
    subject: string | undefined;
    body: string | undefined;
    raw: string | undefined;
}
/** A mail that waits for its delivery: the job id, the time it was accepted, and the mail itself. */
export interface PendingMail {
    /** The job id: `uid:<n>` for a polled mail, the dedupe key for a pushed mail. */
    id: string;
    /** Epoch ms when the mail was accepted. Its admission is judged at this time. */
    acceptedMs: number;
    /** A polled mail: its UID, and whether the listing showed an attachment. */
    poll?: {
        uid: number;
        hasAttachment: boolean;
    };
    /** A pushed mail. */
    push?: PendingPush;
}
export declare function leaseFile(stateDir: string, account: string): string;
export declare function readCursor(file: string): MailCursor | undefined;
export declare function writeCursor(file: string, cursor: MailCursor): void;
/** Moves the cursor up to `lastUid`, never down: a write inside one numbering cannot move it back. */
export declare function raiseCursor(file: string, lastUid: number): void;
/**
 * The cursor a poll starts from: the account's own cursor, or while that file does not exist yet, the lastId that the
 * project's old state file kept. The legacy value is read only in that case.
 */
export declare function startCursor(own: MailCursor | undefined, legacy: () => number | undefined): MailCursor | undefined;
/** Records a handled key as the newest one, within SEEN_LIMIT. */
export declare function recordHandled(file: string, key: string): void;
export declare function readHandled(file: string): string[];
/** Reads `pending/<account>.json`. A missing or malformed file gives no entry, and an entry that is not well formed is skipped. */
export declare function readPending(file: string): PendingMail[];
export declare function writePending(file: string, entries: readonly PendingMail[]): void;
/** The handled keys with `key` moved to the newest end and the list cut to SEEN_LIMIT. */
export declare function markSeen(seen: readonly string[], key: string): string[];
/** Writes a JSON file with mode 0600 through a staged file, so a crash never leaves half a file. */
export declare function writeJsonFile(file: string, value: unknown): void;
