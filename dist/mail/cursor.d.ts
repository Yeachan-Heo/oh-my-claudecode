import type { EmailEnvelope } from '../mcp/sources/email-message.js';
export declare const SEEN_LIMIT = 200;
export interface MailCursor {
    uidValidity: number;
    /** Highest UID handled in this UIDVALIDITY. */
    lastUid: number;
    /** Keys of the latest handled mail, newest last. Keeps a repeated mail from running twice. */
    seen: string[];
    /**
     * Admitted mail that the channel gate refused. The cursor moves past it, so later mail is not held back, and each poll
     * retries it until it is delivered or it ages out. Absent when empty.
     */
    deferred?: DeferredMail[];
}
export interface DeferredMail {
    uid: number;
    key: string;
    /** When the gate first refused the mail, in epoch milliseconds. */
    since: number;
}
export interface FreshMail {
    uid: number;
    key: string;
    envelope: EmailEnvelope;
}
export interface PollPlan {
    /** The cursor before the fresh mail is handled. Differs from the stored one after a first poll or a reset. */
    base: MailCursor;
    /** Mail above the cursor that is not yet handled, oldest first. */
    fresh: FreshMail[];
}
/** The dedupe key of one mail: `mail:<account>:<uidvalidity>:<uid>`. */
export declare function mailKey(account: string, uidValidity: number, uid: number): string;
export declare function planPoll(envelopes: readonly EmailEnvelope[], stored: MailCursor | undefined, account: string): PollPlan;
/** The cursor after one mail is handled. A key without a UID (a push delivery) moves the seen list only. */
export declare function markHandled(cursor: MailCursor, item: {
    key: string;
    uid?: number;
}): MailCursor;
export declare function cursorFile(stateDir: string, account: string): string;
export declare function readCursor(file: string): MailCursor | undefined;
export declare function writeCursor(file: string, cursor: MailCursor): void;
/** Writes a JSON file with mode 0600 through a staged file, so a crash never leaves half a file. */
export declare function writeJsonFile(file: string, value: unknown): void;
