/**
 * Inbox of messages from the chats named in followThrough.sources. The reply listener writes one row for each
 * text message from such a chat; `omc commitments batch` and `scan` read rows after the ledger cursor. The table
 * lives in the ingress queue database, so both readers share one file. Rows stay after they are read, so `propose`
 * can check the sender of a source it is given; the table is bounded: the oldest rows are dropped beyond
 * INBOX_MAX_ROWS.
 */
import type { InboundMessage } from "../../notifications/inbound-router.js";
import { type SourceChannel } from "./store.js";
export declare const INBOX_MAX_ROWS = 500;
export interface InboxRow {
    id: number;
    channel: SourceChannel;
    chat: string;
    messageId: string;
    senderId: string;
    text: string;
    ts: string;
}
/** One message as the listener captures it; `senderId` is the platform id, never a display name. */
export interface CapturedMessage {
    channel: SourceChannel;
    chat: string;
    messageId: string;
    senderId: string;
    text: string;
}
export interface Inbox {
    /** Stores the message; false when the same message of the same chat is already stored. */
    append(message: CapturedMessage, ts: string): boolean;
    since(cursor: number, limit: number): InboxRow[];
    /** The newest row for one message, whether or not it was read. */
    find(channel: SourceChannel, chat: string, messageId: string): InboxRow | undefined;
    close(): void;
}
/** Opens (creating if needed) the inbox in the database at `file`. Pass ":memory:" for a throwaway inbox. */
export declare function openInbox(file: string): Inbox;
/**
 * Stores a message when its chat is in `sources`. Returns false for a chat that is not a source, a message without
 * text, or a message already stored. Sources are read as `<channel>:<chat>`, the form the ledger uses.
 */
export declare function captureMessage(message: CapturedMessage, sources: readonly string[], inbox: Inbox, now: Date): boolean;
/** The inbox of the ingress queue database, opened on first use by the reply listener and the CLI. */
export declare function openSharedInbox(): Inbox;
/**
 * Called by the reply listener for each inbound message, before any reply routing. Does nothing unless
 * OMC_FOLLOW_THROUGH=1. A failure is reported and never stops the reply path.
 */
export declare function noteFollowThroughMessage(message: InboundMessage, report: (line: string) => void): void;
/** The same capture for a platform whose listener does not build an InboundMessage (Lark). */
export declare function noteFollowThroughText(channel: SourceChannel, chat: string, messageId: string, senderId: string, text: string, report: (line: string) => void): void;
