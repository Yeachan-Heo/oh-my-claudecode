/**
 * Owner-local inbox of Lark events. The daemon writes every message it routes (OMC_REPLY_ROUTES) before it injects it into
 * a session, and catch-up writes the messages it reads: `<state>/lark/inbox/<route>/<message_id>.json` (0600, directory
 * 0700). The states are captured -> processing -> replied -> acked. A reply is acknowledged only after the sent reply
 * reads back. Replies to the notifications the bot sent are injected without an inbox item.
 */
import { type FeishuDomain } from "./feishu.js";
export type LarkInboxState = "captured" | "processing" | "replied" | "acked";
export interface LarkInboxItem {
    kind: "message" | "doc_comment";
    messageId: string;
    route: string;
    chatId: string;
    senderId: string;
    text: string;
    /** Creation time in epoch milliseconds, as Lark reports it */
    createTimeMs: number;
    state: LarkInboxState;
    /** Id of the reply that was sent, once the item is replied */
    replyMessageId?: string;
    /** Id of the document comment a doc_comment item belongs to: the target of `docs reply` */
    commentId?: string;
}
export type CapturedLarkEvent = Omit<LarkInboxItem, "state" | "replyMessageId">;
/** Inbox route of one Lark app and chat: the route that reads the chat through that app. */
export declare function larkRouteName(appId: string, chat: string): string;
export declare function inboxDir(stateDir: string, route: string): string;
/** The item of one message, or null when the inbox does not hold it. */
export declare function readItem(stateDir: string, route: string, messageId: string): LarkInboxItem | null;
/**
 * Write a captured event before it is injected. An event already in the inbox is left as it is, so a repeated capture
 * never resets a later state. Returns true when the event was written.
 */
export declare function captureItem(stateDir: string, event: CapturedLarkEvent): boolean;
/** All items of one route, oldest first. */
export declare function listItems(stateDir: string, route: string): LarkInboxItem[];
/** Moves an item to the next state; any other move is refused. */
export declare function advanceItem(stateDir: string, route: string, messageId: string, from: LarkInboxState, to: LarkInboxState, patch?: Partial<LarkInboxItem>): LarkInboxItem;
/** captured -> processing: the event is being handled. Repeated calls keep the item as it is. */
export declare function markProcessing(stateDir: string, route: string, messageId: string): LarkInboxItem;
/** Reaction that shows the event is being handled (Lark emoji type). */
export declare const PROCESSING_REACTION = "Typing";
/** Puts a reaction on a processing message. A failure is not fatal: the state is already in the inbox. */
export declare function reactProcessing(options: {
    domain: FeishuDomain;
    messageId: string;
    token: string;
}): Promise<void>;
/**
 * Idempotency key of the reply to one item. It depends on the item only, so a retry of the same item sends the same key
 * and Lark does not take a second message for it.
 */
export declare function replyUuid(messageId: string): string;
/**
 * Sends a reply to an item and reads the reply back. A captured item goes through processing first. The item becomes
 * acked only when the readback finds the reply; otherwise it stays replied, and `ackItem` repeats the readback.
 */
export declare function replyItem(options: {
    stateDir: string;
    route: string;
    messageId: string;
    domain: FeishuDomain;
    token: string;
    text: string;
}): Promise<LarkInboxItem>;
/** Result of one catch-up page. Without `execute` nothing is written and `captured` stays 0. */
export interface CatchUpResult {
    route: string;
    execute: boolean;
    /** Messages read that were kept: from authorized senders and not from an app, oldest first */
    pageSize: number;
    /** Kept messages that the inbox does not hold yet */
    newMessageIds: string[];
    /** Kept messages newly written by this call */
    captured: number;
    /**
     * Create time (ms) of the newest message read, kept or not. The next catch-up can start from it: its seconds are
     * never later than the message, so a re-read message is dropped as already held.
     */
    cursorMs: number | null;
    /** True when Lark reports more pages after the last page read */
    hasMore: boolean;
}
/**
 * Reads the chat from startTimeSec into the inbox of a route. Pages are read in ascending order until one holds a kept
 * message or Lark has no more pages, so a page of bot or outsider messages does not end the catch-up. Without `execute`
 * it only reports what would be written. With `execute` it writes every kept message and reads each one back.
 */
export declare function catchUpInbox(options: {
    stateDir: string;
    route: string;
    chatId: string;
    domain: FeishuDomain;
    token: string;
    startTimeSec: number;
    /** open_ids whose messages are kept, like the realtime path; other senders and app messages are skipped */
    authorizedOpenIds: string[];
    execute: boolean;
}): Promise<CatchUpResult>;
/** acked only for a replied item whose reply reads back; the caller sees the state that remains. */
export declare function ackItem(options: {
    stateDir: string;
    route: string;
    messageId: string;
    domain: FeishuDomain;
    token: string;
}): Promise<LarkInboxItem>;
