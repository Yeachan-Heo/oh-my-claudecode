/**
 * Owner-local inbox of Lark events. Every event is written before it is injected into a session:
 * `<state>/lark/inbox/<route>/<message_id>.json` (0600, directory 0700). The states are
 * captured -> processing -> replied -> acked. A reply is acknowledged only after the sent reply reads back.
 */

import { chmodSync, mkdirSync, readdirSync, readFileSync } from "fs";
import { join } from "path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import { addReaction, listMessages, readMessage, replyText, type FeishuDomain, type FeishuMessage } from "./feishu.js";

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
}

export type CapturedLarkEvent = Omit<LarkInboxItem, "state" | "replyMessageId">;

const NAME = /^[A-Za-z0-9_-]+$/;

/** Inbox route of one Lark app and chat: the route that reads the chat through that app. */
export function larkRouteName(appId: string, chat: string): string {
  return `${appId}-${chat}`;
}

export function inboxDir(stateDir: string, route: string): string {
  if (!NAME.test(route)) throw new Error("the inbox route name may hold only letters, digits, '-' and '_'");
  return join(stateDir, "lark", "inbox", route);
}

function itemPath(stateDir: string, route: string, messageId: string): string {
  if (!NAME.test(messageId)) throw new Error("the inbox message id may hold only letters, digits, '-' and '_'");
  return join(inboxDir(stateDir, route), `${messageId}.json`);
}

function writeItem(stateDir: string, item: LarkInboxItem): void {
  const dir = inboxDir(stateDir, item.route);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = itemPath(stateDir, item.route, item.messageId);
  atomicWriteFileSync(path, `${JSON.stringify(item, null, 2)}\n`);
  chmodSync(path, 0o600);
}

/** The item of one message, or null when the inbox does not hold it. */
export function readItem(stateDir: string, route: string, messageId: string): LarkInboxItem | null {
  const path = itemPath(stateDir, route, messageId);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as LarkInboxItem;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Write a captured event before it is injected. An event already in the inbox is left as it is, so a repeated capture
 * never resets a later state. Returns true when the event was written.
 */
export function captureItem(stateDir: string, event: CapturedLarkEvent): boolean {
  if (readItem(stateDir, event.route, event.messageId) !== null) return false;
  writeItem(stateDir, { ...event, state: "captured" });
  return true;
}

/** All items of one route, oldest first. */
export function listItems(stateDir: string, route: string): LarkInboxItem[] {
  let names: string[];
  try {
    names = readdirSync(inboxDir(stateDir, route));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const items: LarkInboxItem[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const item = readItem(stateDir, route, name.slice(0, -".json".length));
    if (item !== null) items.push(item);
  }
  return items.sort((a, b) => a.createTimeMs - b.createTimeMs);
}

/** Moves an item to the next state; any other move is refused. */
function advance(stateDir: string, route: string, messageId: string, from: LarkInboxState, to: LarkInboxState, patch: Partial<LarkInboxItem> = {}): LarkInboxItem {
  const item = readItem(stateDir, route, messageId);
  if (item === null) throw new Error(`no inbox item ${messageId} on route ${route}`);
  if (item.state !== from) throw new Error(`inbox item ${messageId} is ${item.state}, expected ${from}`);
  const next: LarkInboxItem = { ...item, ...patch, state: to };
  writeItem(stateDir, next);
  return next;
}

/** captured -> processing: the event is being handled. Repeated calls keep the item as it is. */
export function markProcessing(stateDir: string, route: string, messageId: string): LarkInboxItem {
  const item = readItem(stateDir, route, messageId);
  if (item !== null && item.state === "processing") return item;
  return advance(stateDir, route, messageId, "captured", "processing");
}

/** Reaction that shows the event is being handled (Lark emoji type). */
export const PROCESSING_REACTION = "Typing";

/** Puts a reaction on a processing message. A failure is not fatal: the state is already in the inbox. */
export async function reactProcessing(options: { domain: FeishuDomain; messageId: string; token: string }): Promise<void> {
  await addReaction({ ...options, emojiType: PROCESSING_REACTION });
}

/**
 * Sends a reply to a processing item and reads the reply back. The item becomes acked only when the readback finds
 * the reply; otherwise it stays replied, and `ackItem` repeats the readback.
 */
export async function replyItem(options: {
  stateDir: string;
  route: string;
  messageId: string;
  domain: FeishuDomain;
  token: string;
  text: string;
}): Promise<LarkInboxItem> {
  const { stateDir, route, messageId, domain, token, text } = options;
  const item = readItem(stateDir, route, messageId);
  if (item === null) throw new Error(`no inbox item ${messageId} on route ${route}`);
  if (item.kind !== "message") throw new Error(`inbox item ${messageId} is a ${item.kind}; only message items get an IM reply`);
  if (item.state !== "processing") throw new Error(`inbox item ${messageId} is ${item.state}; reply needs processing`);

  const replyMessageId = await replyText({ domain, parentMessageId: messageId, text, token });
  if (replyMessageId === undefined) throw new Error("Lark did not return the id of the reply");
  const replied = advance(stateDir, route, messageId, "processing", "replied", { replyMessageId });
  return (await verifyReplyAndAck(stateDir, route, replied, domain, token)) ?? replied;
}

/** Result of one catch-up page. Without `execute` nothing is written and `captured` stays 0. */
export interface CatchUpResult {
  route: string;
  execute: boolean;
  /** Messages of the page that were kept: from authorized senders and not from the bot, oldest first */
  pageSize: number;
  /** Messages of the page that the inbox does not hold yet */
  newMessageIds: string[];
  /** Messages newly written by this call */
  captured: number;
  /** Create time of the newest kept message; the route cursor file takes it with `execute`. Nothing reads that file yet: the command starts from --start. */
  cursorMs: number | null;
  /** True when Lark reports more pages after this one; they are not read by this call */
  hasMore: boolean;
}

function textOf(message: FeishuMessage): string {
  if (message.msg_type !== "text") return "";
  try {
    const text = (JSON.parse(message.body?.content ?? "{}") as { text?: unknown }).text;
    return typeof text === "string" ? text : "";
  } catch {
    return "";
  }
}

/**
 * Reads one ascending page of a chat from startTimeSec into the inbox of a route. Without `execute` it only reports what
 * would be written. With `execute` it first writes every message and reads each one back, and only then moves the
 * route cursor, so a repeated call never duplicates a message id.
 */
export async function catchUpInbox(options: {
  stateDir: string;
  route: string;
  chatId: string;
  domain: FeishuDomain;
  token: string;
  startTimeSec: number;
  /** open_ids whose messages are kept, like the realtime path; other senders and app messages are skipped */
  authorizedOpenIds: string[];
  execute: boolean;
}): Promise<CatchUpResult> {
  const { stateDir, route, chatId, domain, token, startTimeSec, authorizedOpenIds, execute } = options;
  const page = await listMessages({ domain, chatId, startTimeSec, token });
  const events: CapturedLarkEvent[] = page.items
    .filter((message) => message.sender?.sender_type !== "app" && authorizedOpenIds.includes(message.sender?.id ?? ""))
    .map((message) => ({
      kind: "message",
      messageId: message.message_id,
      route,
      chatId: message.chat_id || chatId,
      senderId: message.sender?.id ?? "",
      text: textOf(message),
      createTimeMs: Number(message.create_time),
    }));
  const fresh = events.filter((event) => readItem(stateDir, route, event.messageId) === null);
  const newest = events.reduce<number | null>(
    (max, event) => (Number.isFinite(event.createTimeMs) && (max === null || event.createTimeMs > max) ? event.createTimeMs : max),
    null,
  );
  const result: CatchUpResult = {
    route,
    execute,
    pageSize: events.length,
    newMessageIds: fresh.map((event) => event.messageId),
    captured: 0,
    cursorMs: newest,
    hasMore: page.hasMore,
  };
  if (!execute) return result;

  for (const event of events) {
    if (captureItem(stateDir, event)) result.captured++;
  }
  for (const event of events) {
    if (readItem(stateDir, route, event.messageId) === null) throw new Error(`inbox readback missed ${event.messageId}; cursor not moved`);
  }
  if (newest !== null) writeCursor(stateDir, route, newest);
  return result;
}

/** The route cursor: create time (ms) of the newest message the catch-up has read back. */
function writeCursor(stateDir: string, route: string, cursorMs: number): void {
  inboxDir(stateDir, route);
  const root = join(stateDir, "lark", "inbox");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const path = join(root, `${route}.cursor.json`);
  atomicWriteFileSync(path, `${JSON.stringify({ lastCreateTimeMs: cursorMs })}\n`);
  chmodSync(path, 0o600);
}

/** acked only for a replied item whose reply reads back; the caller sees the state that remains. */
export async function ackItem(options: {
  stateDir: string;
  route: string;
  messageId: string;
  domain: FeishuDomain;
  token: string;
}): Promise<LarkInboxItem> {
  const { stateDir, route, messageId, domain, token } = options;
  const item = readItem(stateDir, route, messageId);
  if (item === null) throw new Error(`no inbox item ${messageId} on route ${route}`);
  if (item.state === "acked") return item;
  if (item.state !== "replied" || item.replyMessageId === undefined) {
    throw new Error(`inbox item ${messageId} is ${item.state}; ACK needs a sent reply`);
  }
  const acked = await verifyReplyAndAck(stateDir, route, item, domain, token);
  if (acked === null) throw new Error(`the reply to ${messageId} did not read back; no ACK`);
  return acked;
}

async function verifyReplyAndAck(
  stateDir: string,
  route: string,
  item: LarkInboxItem,
  domain: FeishuDomain,
  token: string,
): Promise<LarkInboxItem | null> {
  if (item.replyMessageId === undefined) return null;
  const readBack = await readMessage({ domain, messageId: item.replyMessageId, token });
  if (readBack === undefined || readBack.messageId !== item.replyMessageId) return null;
  return advance(stateDir, route, item.messageId, "replied", "acked");
}
