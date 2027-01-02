/**
 * Chat outbox: one queue for alerts and replies that a chat platform did not accept (opt-in: OMC_NOTIFY_OUTBOX=1).
 *
 * An entry is one message for one chat target, kept as <notify-outbox>/chat/<id>.json. It holds the masked text parts
 * and the target, never the bot token or the webhook URL: the send reads the chat's configuration when it sends, so a
 * new key works without rewriting the queue. A worker (runChatOutbox) holds one lock per chat target while the target
 * has sendable entries, sends them when due and exits once it holds no lock.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { basename, join } from "node:path";
import { atomicWriteFileSync } from "../lib/atomic-write.js";
import {
  acquireFileLockSync,
  lockPathFor,
  releaseFileLockSync,
  withFileLockSync,
  type FileLockHandle,
} from "../lib/file-lock.js";
import { ChannelApiError } from "./channel-transports.js";
import { chatConfigFor, chatTarget, replyDestination, type ChatPlatformConfig } from "./chat-delivery.js";
import { deliverySessionIds, maskedQueueBody, outboxEnabled, outboxRoot, spawnOutboxFlush } from "./outbox.js";
import {
  getEffectivePlatformConfig,
  replyMessageIds,
  sendDiscord,
  sendDiscordBot,
  sendSlack,
  sendSlackBot,
  sendTelegram,
} from "./dispatcher.js";
import { addAlertMessages, isAlertOpen, noteSettled, type OpenMessage } from "./open-alerts.js";
import { registerMessage } from "./session-registry.js";
import { partsToRepeat, SendNetworkError, type RefusalScope, type RetryHint } from "./send-failure.js";
import { replyMappingOf, type ReplyMapping } from "./reply-mapping.js";
import type {
  DiscordBotNotificationConfig,
  DiscordNotificationConfig,
  NotificationConfig,
  NotificationEvent,
  NotificationPayload,
  NotificationPlatform,
  NotificationResult,
  SlackBotNotificationConfig,
  SlackNotificationConfig,
  TelegramNotificationConfig,
} from "./types.js";
import { offRecordMarkerExists } from "../../scripts/lib/off-record-gate.mjs";

export type ChatPlatform = "telegram" | "discord" | "discord-bot" | "slack" | "slack-bot";

export interface ChatEntry {
  v: 1;
  id: string;
  purpose: "alert" | "reply";
  platform: ChatPlatform;
  target: string;
  event: NotificationEvent | "channel-block";
  /** The session the message is about. */
  ownerSessionId: string;
  /** Sessions checked for the off-record marker before a send. */
  sessionIds: string[];
  queuedAt: string;
  dueAt: string;
  attempts: number;
  /** The whole target waits until this time (rate limit). */
  holdUntil?: string;
  /** First 16 hex characters of sha256 of the key the chat refused; the entry waits for another key. */
  refusedKey?: string;
  /** Masked text parts in send order; the first one goes next. */
  parts: string[];
  /** Set before a request and removed after its answer; found at pickup, the outcome of that request is unknown. */
  inFlight?: true;
  unknownTries: number;
  alert?: { subject: string; id: string };
  mapping?: ReplyMapping;
  tmuxPaneId?: string;
}

export interface ChatEnqueueInput {
  purpose: "alert" | "reply";
  platform: ChatPlatform;
  target: string;
  event: NotificationEvent | "channel-block";
  ownerSessionId: string;
  sessionIds: string[];
  /** Masked later by the queue. With `failed`, the first part is the one the failed try stopped at: the uncertain part, or the first unsent one. */
  parts: string[];
  /** The failed first try, which sets the first term. Absent: the message is due at once. */
  failed?: RetryHint;
  alert?: { subject: string; id: string };
  mapping?: ReplyMapping;
  tmuxPaneId?: string;
}

export interface ChatDrainReport {
  /** Parts that went out. */
  sent: number;
  /** Parts or entries removed unsent: refused, outcome unknown, off-record, expired or superseded. */
  dropped: number;
  /** Entries still on disk when the run ended. */
  pending: number;
  /** Nothing was sent for lack of a lock: the entries were waiting, and another process held their chat. */
  busy: boolean;
}

export interface ChatOutboxOptions {
  /** One pass only: the locks are released and the entries stay queued. */
  once?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ENTRIES = 200;
const ENTRY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EXPIRED_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Waits after a refusal that may be repeated, one per attempt; the last one repeats. */
const NO_TERMS_MS = [5_000, 15_000, 60_000, 300_000, 900_000, 1_800_000];
/** Waits after an unknown outcome of an alert part; the part is dropped at the fifth. */
const UNKNOWN_TERMS_MS = [15_000, 60_000, 300_000, 900_000];
const MAX_UNKNOWN_TRIES = 5;
const LATE_AFTER_MS = 10 * 60 * 1000;
const LOCK_STALE_MS = 120_000;
/** How long a write or removal of one entry file waits for its lock, which is held for a few milliseconds at most. */
const ENTRY_LOCK_WAIT_MS = 2_000;
const MAX_SLEEP_MS = 5_000;
const REPLY_PLATFORMS: ReadonlySet<ChatPlatform> = new Set<ChatPlatform>(["telegram", "discord-bot", "slack-bot"]);
const PLATFORMS: ReadonlySet<string> = new Set(["telegram", "discord", "discord-bot", "slack", "slack-bot"]);
const CHAT_DIR = "chat";
const EXPIRED_DIR = "expired";
const CORRUPT_DIR = "corrupt";

let lastQueuedMs = 0;

interface Stored {
  file: string;
  entry: ChatEntry;
}

export function chatOutboxEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return outboxEnabled(env);
}

/** Whether a platform name is one the chat queue sends to. */
export function isChatPlatform(platform: string): platform is ChatPlatform {
  return PLATFORMS.has(platform);
}

function chatDir(): string {
  return join(outboxRoot(), CHAT_DIR);
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function ageOf(entry: ChatEntry, at: number): number {
  return Math.max(0, at - Date.parse(entry.queuedAt));
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function sha16(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** The key a chat is refused for: the bot token, or the URL of a plain webhook. Undefined when the config has none. */
function keyOf(platform: ChatPlatform, config: ChatPlatformConfig): string | undefined {
  const key =
    platform === "discord" || platform === "slack"
      ? (config as DiscordNotificationConfig | SlackNotificationConfig).webhookUrl
      : (config as TelegramNotificationConfig | DiscordBotNotificationConfig | SlackBotNotificationConfig).botToken;
  return key === undefined || key === "" ? undefined : key;
}

/** The hash of a key as the queue stores it: a refused key is recognised without keeping the key. */
function keyHash(key: string): string {
  return sha16(key);
}

function keyHashOf(platform: ChatPlatform, target: string, event: ChatEntry["event"]): string | undefined {
  const config = chatConfigFor(platform, target, event);
  const key = config === undefined ? undefined : keyOf(platform, config);
  return key === undefined ? undefined : keyHash(key);
}

type FileRead = { kind: "entry"; entry: ChatEntry } | { kind: "foreign" } | { kind: "corrupt" } | { kind: "gone" };

function isChatEntry(value: unknown): value is ChatEntry {
  const e = value as Record<string, unknown>;
  const time = (x: unknown): boolean => typeof x === "string" && !Number.isNaN(Date.parse(x));
  return (
    e.v === 1 &&
    typeof e.id === "string" &&
    e.id !== "" &&
    (e.purpose === "alert" || e.purpose === "reply") &&
    typeof e.platform === "string" &&
    PLATFORMS.has(e.platform) &&
    typeof e.target === "string" &&
    typeof e.event === "string" &&
    typeof e.ownerSessionId === "string" &&
    Array.isArray(e.sessionIds) &&
    e.sessionIds.every((id) => typeof id === "string") &&
    time(e.queuedAt) &&
    time(e.dueAt) &&
    typeof e.attempts === "number" &&
    typeof e.unknownTries === "number" &&
    Array.isArray(e.parts) &&
    e.parts.every((part) => typeof part === "string") &&
    (e.holdUntil === undefined || time(e.holdUntil)) &&
    (e.refusedKey === undefined || typeof e.refusedKey === "string") &&
    (e.inFlight === undefined || e.inFlight === true)
  );
}

/** Reads one queue file without changing it. A file that cannot be read now is foreign, so it is left alone. */
function readEntryFile(file: string): FileRead {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return isMissing(error) ? { kind: "gone" } : { kind: "foreign" };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { kind: "corrupt" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "corrupt" };
  // An entry written by a newer OMC is kept as it is.
  if ((value as { v?: unknown }).v !== 1) return { kind: "foreign" };
  return isChatEntry(value) ? { kind: "entry", entry: value } : { kind: "corrupt" };
}

function listChatFiles(): string[] {
  const dir = chatDir();
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => join(dir, name));
}

function countJson(dir: string): number {
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith(".json")).length : 0;
}

/** The queue's entries, with unreadable JSON moved to corrupt/. Other versions and unreadable files stay where they are. */
function readQueue(): Stored[] {
  const queue: Stored[] = [];
  for (const file of listChatFiles()) {
    const read = readEntryFile(file);
    if (read.kind === "entry") queue.push({ file, entry: read.entry });
    else if (read.kind === "corrupt") quarantineCorrupt(file);
  }
  return queue;
}

function serialize(entry: ChatEntry): string {
  return `${JSON.stringify(entry)}\n`;
}

/**
 * Rewrites an entry atomically, under the entry's lock, so a reader sees the old file or the new one, never a part of it.
 * A file removed meanwhile (by dropQueuedChats, say) is not written again: the existence check runs under the same lock, so
 * nothing is created. False when the file is gone. Any other error throws, and so does a lock that cannot be taken within
 * ENTRY_LOCK_WAIT_MS: the caller does not send what it could not record, and runPass skips the target.
 */
function rewriteEntry(file: string, entry: ChatEntry): boolean {
  return withFileLockSync(
    lockPathFor(file),
    () => {
      if (!existsSync(file)) return false;
      atomicWriteFileSync(file, serialize(entry), undefined, undefined, true);
      return true;
    },
    { timeoutMs: ENTRY_LOCK_WAIT_MS },
  );
}

/** Removes a queue file. False when it was already gone; any other error throws. */
function removeFile(file: string): boolean {
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function quarantineCorrupt(file: string): void {
  try {
    const dir = join(chatDir(), CORRUPT_DIR);
    ensureDir(dir);
    renameSync(file, join(dir, basename(file)));
  } catch {
    // Another process moved or removed it.
  }
}

/**
 * Moves an entry to expired/ with its text removed, so the expired copy keeps no message. The file is renamed first, so an
 * entry removed meanwhile is not copied. False when the entry was gone; another error throws.
 */
function expireEntry(file: string, entry: ChatEntry): boolean {
  const dir = join(chatDir(), EXPIRED_DIR);
  ensureDir(dir);
  const target = join(dir, basename(file));
  try {
    renameSync(file, target);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  const copy: ChatEntry = { ...entry, parts: [] };
  delete copy.inFlight;
  try {
    atomicWriteFileSync(target, serialize(copy), undefined, undefined, true);
  } catch (error) {
    // The text must not stay in expired/; the error that stopped the copy is the one to report.
    try {
      removeFile(target);
    } catch {
      // The copy stays with its text; the error below stops the run anyway.
    }
    throw error;
  }
  return true;
}

/** Removes expired copies older than seven days. A negative age after a clock change counts as zero. */
function sweepExpired(at: number): void {
  const dir = join(chatDir(), EXPIRED_DIR);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const file = join(dir, name);
      if (Math.max(0, at - statSync(file).mtimeMs) > EXPIRED_KEEP_MS) unlinkSync(file);
    } catch {
      // Gone already.
    }
  }
}

/** The names of the temp file and the rollback link that an atomic write leaves behind when its process dies. */
const LEFTOVER_NAME = /\.(tmp|rollback)\.[0-9a-f-]{36}$/;

/**
 * Removes temp files and rollback links older than LOCK_STALE_MS, and the locks whose owner is dead, that a dead process left in
 * a queue folder. A lock is taken with the owner rule of acquireFileLockSync: a lock held by a live owner is not taken.
 */
function sweepLeftovers(dir: string, at: number): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      if (LEFTOVER_NAME.test(name)) {
        if (Math.max(0, at - statSync(file).mtimeMs) > LOCK_STALE_MS) unlinkSync(file);
      } else if (name.endsWith(".lock")) {
        const handle = acquireFileLockSync(file, { timeoutMs: 0, staleLockMs: LOCK_STALE_MS });
        if (handle !== null) releaseFileLockSync(handle);
      }
    } catch {
      // Gone already, or held by a live owner.
    }
  }
}

/** Milliseconds for a new entry: strictly later than the previous entry this process queued. */
function nextQueuedMs(clock: () => number): number {
  const ms = Math.max(clock(), lastQueuedMs + 1);
  lastQueuedMs = ms;
  return ms;
}

function setWait(entry: ChatEntry, at: number, waitMs: number, afterMs: number | undefined): void {
  entry.dueAt = iso(at + Math.max(waitMs, afterMs ?? 0));
  if (afterMs !== undefined) entry.holdUntil = iso(at + afterMs);
}

/** Sets the first term of an entry whose first try failed. */
function scheduleFailed(entry: ChatEntry, failed: RetryHint, queued: number): void {
  if (failed.refusedKey) {
    const hash = keyHashOf(entry.platform, entry.target, entry.event);
    if (hash !== undefined) entry.refusedKey = hash;
    setWait(entry, queued, 0, failed.afterMs);
    return;
  }
  if (failed.delivered === "no") {
    entry.attempts = 1;
    setWait(entry, queued, NO_TERMS_MS[0], failed.afterMs);
    return;
  }
  if (entry.purpose === "reply") {
    // A reply part is never sent again after an unknown outcome: the next pickup drops it.
    entry.inFlight = true;
    setWait(entry, queued, 0, failed.afterMs);
    return;
  }
  entry.unknownTries = 1;
  setWait(entry, queued, UNKNOWN_TERMS_MS[0], failed.afterMs);
}

/**
 * Stores one message for a later send. Returns false when nothing was stored: the switch is off, the queue is full,
 * the text cannot be masked, the disk refuses the write, or a reply has no chat to send to. The caller then sends it
 * directly. Never throws.
 */
export function enqueueChat(input: ChatEnqueueInput, options: { now?: () => number } = {}): boolean {
  try {
    if (!chatOutboxEnabled() || input.parts.length === 0) return false;
    if (input.purpose === "reply" && !REPLY_PLATFORMS.has(input.platform)) return false;
    if (listChatFiles().length >= MAX_ENTRIES) return false;
    const masked = maskedQueueBody({ parts: input.parts });
    if (masked === undefined || !Array.isArray(masked.parts)) return false;
    const queued = nextQueuedMs(options.now ?? Date.now);
    const entry: ChatEntry = {
      v: 1,
      id: randomUUID(),
      purpose: input.purpose,
      platform: input.platform,
      target: input.target,
      event: input.event,
      ownerSessionId: input.ownerSessionId,
      sessionIds: input.sessionIds,
      queuedAt: iso(queued),
      dueAt: iso(queued),
      attempts: 0,
      unknownTries: 0,
      parts: masked.parts as string[],
    };
    if (input.alert !== undefined) entry.alert = input.alert;
    if (input.mapping !== undefined) entry.mapping = input.mapping;
    if (input.tmuxPaneId !== undefined) entry.tmuxPaneId = input.tmuxPaneId;
    if (input.failed !== undefined) scheduleFailed(entry, input.failed, queued);
    ensureDir(chatDir());
    atomicWriteFileSync(join(chatDir(), `${entry.id}.json`), serialize(entry), undefined, undefined, true);
    return true;
  } catch {
    return false;
  }
}

/** Whether a reply to this chat target is waiting in the queue. */
export function hasQueuedReplies(platform: ChatPlatform, target: string): boolean {
  return listChatFiles().some((file) => {
    const read = readEntryFile(file);
    return read.kind === "entry" && read.entry.purpose === "reply" && read.entry.platform === platform && read.entry.target === target;
  });
}

/** Counts of queued entries (the one being sent included) and of expired copies. Contains no message text. */
export function chatQueueStatus(): { queued: number; expired: number } {
  return { queued: listChatFiles().length, expired: countJson(join(chatDir(), EXPIRED_DIR)) };
}

/**
 * The messages of a notification that the chat platforms sent, for the open question's record (open-alerts.ts): the last
 * message of each platform that took it, with the text it was sent with. Only Telegram, Discord bot and Slack bot messages
 * can be edited later, so the others are left out, as are sends that failed and chats without a target.
 */
export function openMessagesOf(
  config: NotificationConfig,
  event: NotificationEvent,
  payload: NotificationPayload,
  platformMessages: Map<NotificationPlatform, string> | undefined,
  results: NotificationResult[],
): OpenMessage[] {
  const messages: OpenMessage[] = [];
  for (const result of results) {
    if (!result.success || !isChatPlatform(result.platform) || !REPLY_PLATFORMS.has(result.platform)) continue;
    const messageId = replyMessageIds(result).at(-1);
    const chat = getEffectivePlatformConfig<ChatPlatformConfig>(result.platform, config, event);
    const target = chat === undefined ? undefined : chatTarget(result.platform, chat);
    if (messageId === undefined || target === undefined) continue;
    messages.push({
      platform: result.platform,
      target,
      event,
      messageId,
      text: result.lastText ?? platformMessages?.get(result.platform) ?? payload.message,
    });
  }
  return messages;
}

/**
 * Removes the questions and idle notices a session queued, when the session ends. Returns how many were removed.
 * The removal holds the entry's lock, as rewriteEntry does, so a write in progress cannot bring the file back. A removed
 * entry that is being sent is not written back: its file is gone.
 */
export function dropQueuedChats(sessionId: string): number {
  let removed = 0;
  for (const file of listChatFiles()) {
    const read = readEntryFile(file);
    if (read.kind !== "entry" || read.entry.ownerSessionId !== sessionId) continue;
    if (read.entry.event !== "ask-user-question" && read.entry.event !== "session-idle") continue;
    try {
      if (withFileLockSync(lockPathFor(file), () => removeFile(file), { timeoutMs: ENTRY_LOCK_WAIT_MS })) removed += 1;
    } catch {
      // Locked past the wait: this entry stays, and the other entries are still removed.
    }
  }
  return removed;
}

/** Starts the chat worker detached when something is queued. Never throws. */
export function ensureChatWorker(): void {
  try {
    if (chatOutboxEnabled() && listChatFiles().length > 0) spawnOutboxFlush(true);
  } catch {
    // The next notification or relay flush starts the worker.
  }
}

/** The message of one chat platform: the parts to send and, for a failed send, the hint that says when to try again. */
interface ChatMessage {
  /** Absent: the whole message is queued. */
  parts?: string[];
  failed?: RetryHint;
  /** The open question the message belongs to; the worker sends it only while the question is still open. */
  alert?: AlertRef;
}

/** The open question a queued message answers: its subject and the record id of this question (open-alerts.ts). */
export type AlertRef = { subject: string; id: string };

/**
 * The queue entry for one chat platform's message of a notification, or undefined when the configuration has no chat
 * target for the platform. The text is the one the direct send would have sent, unless the caller gives the parts.
 */
function chatInput(
  platform: ChatPlatform,
  config: NotificationConfig,
  event: NotificationEvent,
  payload: NotificationPayload,
  platformMessages: Map<NotificationPlatform, string> | undefined,
  message: ChatMessage = {},
): ChatEnqueueInput | undefined {
  const chat = getEffectivePlatformConfig<ChatPlatformConfig>(platform, config, event);
  const target = chat === undefined ? undefined : chatTarget(platform, chat);
  if (target === undefined) return undefined;
  return {
    purpose: "alert",
    platform,
    target,
    event,
    ownerSessionId: payload.sessionId,
    sessionIds: deliverySessionIds(payload.sessionId),
    parts: message.parts ?? [platformMessages?.get(platform) ?? payload.message],
    failed: message.failed,
    alert: message.alert,
    mapping: replyMappingOf(payload),
    tmuxPaneId: payload.tmuxPaneId,
  };
}

/**
 * Stores the chat platforms' messages of a session-end notification for an immediate send by the queue, so the hook does
 * not wait for the network. Returns one result per platform stored; the caller takes those platforms out of the direct
 * send. A platform the queue does not take (no chat target, a full queue, a failed write) gets no result and is sent
 * directly, as before.
 */
export function queueChatNow(
  config: NotificationConfig,
  event: NotificationEvent,
  payload: NotificationPayload,
  platformMessages: Map<NotificationPlatform, string> | undefined,
  platforms: ReadonlySet<NotificationPlatform>,
  alert?: AlertRef,
): NotificationResult[] {
  const stored: NotificationResult[] = [];
  for (const platform of platforms) {
    if (!isChatPlatform(platform)) continue;
    const input = chatInput(platform, config, event, payload, platformMessages, { alert });
    if (input !== undefined && enqueueChat(input)) stored.push({ platform, success: false, queued: true });
  }
  return stored;
}

/**
 * Stores the messages of failed chat sends that may be repeated. A result with a retry hint on a chat platform is queued
 * with the parts to repeat (`partsToRepeat`: the uncertain part first, then the unsent ones), and gets `queued` when the
 * queue took it. When the chat already holds an entry refused with its key, nothing is sent to it until a new key is set,
 * so the result also gets `refusedKey`. Any other result, and one the queue did not take, keeps its failure as it was.
 * The worker is started by the caller.
 */
export function queueFailedChats(
  config: NotificationConfig,
  event: NotificationEvent,
  payload: NotificationPayload,
  platformMessages: Map<NotificationPlatform, string> | undefined,
  results: NotificationResult[],
  alert?: AlertRef,
): void {
  for (const result of results) {
    if (result.retry === undefined || !isChatPlatform(result.platform)) continue;
    const input = chatInput(result.platform, config, event, payload, platformMessages, {
      parts: partsToRepeat(result.retry),
      failed: result.retry,
      alert,
    });
    if (input === undefined || !enqueueChat(input)) continue;
    result.queued = true;
    if (refusedNow(groupEntries(input.platform, input.target), Date.now())) result.retry = { ...result.retry, refusedKey: true };
  }
}

/**
 * The configuration an entry is sent with now, or undefined when it cannot be sent: no configuration for its chat, no
 * key, the key it was refused with, or no destination for a reply.
 */
function sendableConfig(entry: ChatEntry): ChatPlatformConfig | undefined {
  const config = chatConfigFor(entry.platform, entry.target, entry.event);
  if (config === undefined) return undefined;
  const key = keyOf(entry.platform, config);
  if (key === undefined || entry.refusedKey === keyHash(key)) return undefined;
  if (entry.purpose === "reply" && replyDestination(entry.platform, config) === undefined) return undefined;
  return config;
}

function groupKey(platform: ChatPlatform, target: string): string {
  return `${platform}|${target}`;
}

function lockPathOf(platform: ChatPlatform, target: string): string {
  return join(chatDir(), `worker-${sha16(groupKey(platform, target))}.lock`);
}

/** The entries of one chat target, oldest first. */
function groupEntries(platform: ChatPlatform, target: string): Stored[] {
  return readQueue()
    .filter((stored) => stored.entry.platform === platform && stored.entry.target === target)
    .sort((a, b) => Date.parse(a.entry.queuedAt) - Date.parse(b.entry.queuedAt));
}

/**
 * Whether an entry of the target was refused with the key the chat is configured with now. Such a target sends nothing until
 * a new key is set, later entries included: the target is treated as one without configuration. An entry older than a day is
 * about to be expired, so it does not hold the target.
 */
function refusedNow(entries: Stored[], at: number): boolean {
  return entries.some(({ entry }) => {
    if (ageOf(entry, at) > ENTRY_MAX_AGE_MS) return false;
    const config = entry.refusedKey === undefined ? undefined : chatConfigFor(entry.platform, entry.target, entry.event);
    const key = config === undefined ? undefined : keyOf(entry.platform, config);
    return key !== undefined && entry.refusedKey === keyHash(key);
  });
}

function hasSendable(platform: ChatPlatform, target: string, at: number): boolean {
  const entries = groupEntries(platform, target);
  return !refusedNow(entries, at) && entries.some((stored) => sendableConfig(stored.entry) !== undefined);
}

/** The latest hold of a target: no request is made to it before this time. */
function groupHoldUntil(entries: Stored[]): number {
  return Math.max(0, ...entries.map((stored) => (stored.entry.holdUntil ? Date.parse(stored.entry.holdUntil) : 0)));
}

/** One chat target this process holds the lock of. */
interface HeldGroup {
  platform: ChatPlatform;
  target: string;
  handle: FileLockHandle;
  /** The lock file content this process wrote. Another content means another process owns the lock now. */
  content: string;
  lost: boolean;
}

function closeHandle(handle: FileLockHandle): void {
  try {
    closeSync(handle.fd);
  } catch {
    // Already closed.
  }
}

function takeGroupLock(platform: ChatPlatform, target: string): HeldGroup | null {
  const handle = acquireFileLockSync(lockPathOf(platform, target), { timeoutMs: 0, staleLockMs: LOCK_STALE_MS });
  if (handle === null) return null;
  try {
    return { platform, target, handle, content: readFileSync(handle.path, "utf8"), lost: false };
  } catch {
    closeHandle(handle);
    return null;
  }
}

/**
 * Whether this process still holds the lock: its content is still the one it wrote. A held lock gets a fresh age, so
 * another process does not take it as stale. A lock whose content changed or vanished is lost for good.
 */
function holdsGroupLock(group: HeldGroup): boolean {
  if (group.lost) return false;
  try {
    if (readFileSync(group.handle.path, "utf8") !== group.content) {
      group.lost = true;
      return false;
    }
    const now = new Date();
    utimesSync(group.handle.path, now, now);
    return true;
  } catch {
    group.lost = true;
    return false;
  }
}

/** Releases a lock this process still holds. A lost lock is only closed: the file belongs to the process that took it. */
function releaseGroupLock(group: HeldGroup): void {
  if (holdsGroupLock(group)) releaseFileLockSync(group.handle);
  else closeHandle(group.handle);
}

type Log = (line: string) => void;

interface Context {
  now: () => number;
  log: Log;
  report: ChatDrainReport;
  /** Messages of questions closed while their alert was sent; noted closed after the pass that sent them (noteClosed). */
  closed: OpenMessage[];
  /** Chat targets a file error stopped in this run; they wait for the next run, the others go on. */
  skipped: Set<string>;
}

/** The reply listener log, which the worker shares with the daemon. Loaded before the first lock is taken. */
async function loadLog(): Promise<Log> {
  try {
    const { logReplyListener } = await import("./reply-listener.js");
    return logReplyListener;
  } catch {
    return (line) => console.error(line);
  }
}

/** The outcome of one send of a part: the message ids of what went out, and the hint when it failed. */
interface PartResult {
  success: boolean;
  messageIds: string[];
  /** Set on a failure that may be repeated, and on a part refusal that leaves parts after it unsent (their `unsent`). */
  retry?: RetryHint;
  /** Set on a refusal for good: whether it covers this part only or the whole chat. A part refusal may come with `retry`. */
  refusal?: RefusalScope;
  /** The text of the last message the part sent, when the platform reports it (see NotificationResult.lastText). */
  lastText?: string;
}

function retryOf(error: unknown): RetryHint | undefined {
  if (error instanceof ChannelApiError || error instanceof SendNetworkError) return error.retry;
  // A failure the send does not classify may have reached the chat.
  return { delivered: "unknown" };
}

function partOf(result: NotificationResult): PartResult {
  return {
    success: result.success,
    messageIds: replyMessageIds(result),
    retry: result.retry,
    refusal: result.refusal,
    lastText: result.lastText,
  };
}

function localClock(time: string): string {
  const date = new Date(Date.parse(time));
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * The text an alert part is sent with: the stored text, behind a note when the send is late. A repeated part can already start
 * with the note (the part was split and its first piece failed), so the note is added only when it is not there.
 */
function alertText(entry: ChatEntry, at: number): string {
  const message = entry.parts[0] ?? "";
  if (at - Date.parse(entry.queuedAt) <= LATE_AFTER_MS) return message;
  const note = `Delayed message, first tried at ${localClock(entry.queuedAt)}.\n`;
  return message.startsWith(note) ? message : `${note}${message}`;
}

/** Sends an alert part through the platform's own sender, which adds the mention and the task label. */
async function sendAlert(entry: ChatEntry, config: ChatPlatformConfig, at: number): Promise<NotificationResult> {
  const message = alertText(entry, at);
  const payload: NotificationPayload = {
    // The sender reads the event for the session-end tags only; a channel block carries none.
    event: entry.event === "channel-block" ? "script-message" : entry.event,
    sessionId: entry.ownerSessionId,
    message,
    timestamp: entry.queuedAt,
    tmuxPaneId: entry.tmuxPaneId,
    tmuxSession: entry.mapping?.tmuxSessionName,
    projectPath: entry.mapping?.projectPath,
  };
  switch (entry.platform) {
    case "telegram":
      return sendTelegram(config as TelegramNotificationConfig, payload);
    case "discord":
      return sendDiscord(config as DiscordNotificationConfig, payload);
    case "discord-bot":
      return sendDiscordBot(config as DiscordBotNotificationConfig, payload);
    case "slack":
      return sendSlack(config as SlackNotificationConfig, payload);
    case "slack-bot":
      return sendSlackBot(config as SlackBotNotificationConfig, payload);
  }
}

/** Sends the first part of an entry. A reply is sent as plain text, without a mention. */
async function sendPart(entry: ChatEntry, config: ChatPlatformConfig, at: number): Promise<PartResult> {
  try {
    if (entry.purpose === "alert") return partOf(await sendAlert(entry, config, at));
    const destination = replyDestination(entry.platform, config);
    if (destination === undefined) throw new Error("no reply destination");
    const messageId = await destination.sendText(entry.parts[0] ?? "", false);
    return { success: true, messageIds: [messageId] };
  } catch (error) {
    const retry = retryOf(error);
    // A refusal for good comes only without a retry hint: with one, the failure may be repeated and is settled as such.
    const refusal = retry === undefined && error instanceof ChannelApiError ? error.refusal : undefined;
    return { success: false, messageIds: [], retry, refusal };
  }
}

/**
 * Records a sent alert part under its open question, so a later answer can edit it. The message is recorded with the text it
 * was sent with: the last message of a split part is the one an edit reaches. A question that was closed while the part was
 * on its way is queued for the note, which noteClosed sends after the pass. Best effort: the part is sent either way.
 */
function recordAlertPart(entry: ChatEntry, alert: AlertRef, part: PartResult, at: number, ctx: Context): void {
  const messageId = part.messageIds.at(-1);
  if (messageId === undefined || !REPLY_PLATFORMS.has(entry.platform)) return;
  const text = part.lastText ?? alertText(entry, at);
  const message: OpenMessage = { platform: entry.platform, target: entry.target, event: entry.event, messageId, text };
  try {
    if (!addAlertMessages(alert.subject, alert.id, [message])) ctx.closed.push(message);
  } catch {
    // The question is not recorded; the message is sent all the same.
  }
}

/** Registers the messages a part sent, so a reply to them reaches the session that sent them. Best effort. */
function registerParts(entry: ChatEntry, messageIds: string[], at: number): void {
  if (entry.mapping === undefined) return;
  for (const messageId of messageIds) {
    try {
      registerMessage({ ...entry.mapping, platform: entry.platform, messageId, createdAt: iso(at) });
    } catch {
      // The message is sent either way.
    }
  }
}

/** A part went out or was dropped: the entry keeps `rest`, or is removed when nothing is left. */
function advance(file: string, entry: ChatEntry, rest: string[], at: number): "again" | "next" {
  if (rest.length === 0) {
    removeFile(file);
    return "next";
  }
  entry.parts = rest;
  delete entry.inFlight;
  entry.attempts = 0;
  entry.unknownTries = 0;
  entry.dueAt = iso(at);
  rewriteEntry(file, entry);
  return "again";
}

/**
 * A failure that may be repeated. A refused key waits for another key. A refusal with a term waits for it. An unknown
 * outcome keeps the part for an alert (the fifth one is dropped) and drops it for a reply, which never resends it.
 */
function settleFailure(
  file: string,
  entry: ChatEntry,
  retry: RetryHint,
  config: ChatPlatformConfig | undefined,
  at: number,
  ctx: Context,
): "again" | "next" | "stop" {
  if (retry.refusedKey) {
    const key = config === undefined ? undefined : keyOf(entry.platform, config);
    if (key !== undefined) entry.refusedKey = keyHash(key);
    // The parts the refused series did not send; the ones sent before it are not repeated.
    const repeat = partsToRepeat(retry);
    entry.parts = repeat ? [...repeat, ...entry.parts.slice(1)] : entry.parts;
    delete entry.inFlight;
    setWait(entry, at, 0, retry.afterMs);
    rewriteEntry(file, entry);
    ctx.log(`chat outbox: ${entry.platform} key refused, waiting for a new key`);
    return "stop";
  }
  if (retry.delivered === "no") {
    const repeat = partsToRepeat(retry);
    entry.parts = repeat ? [...repeat, ...entry.parts.slice(1)] : entry.parts;
    entry.attempts += 1;
    delete entry.inFlight;
    setWait(entry, at, NO_TERMS_MS[Math.min(entry.attempts - 1, NO_TERMS_MS.length - 1)], retry.afterMs);
    rewriteEntry(file, entry);
    return "stop";
  }
  // Unknown: the uncertain piece may already be in the chat. Dropping it keeps the parts after it, the unsent ones.
  if (entry.purpose === "alert") entry.unknownTries += 1;
  if (entry.purpose === "reply" || entry.unknownTries >= MAX_UNKNOWN_TRIES) {
    entry.parts = [...(retry.unsent ?? []), ...entry.parts.slice(1)];
    entry.unknownTries = 0;
    delete entry.inFlight;
    ctx.report.dropped += 1;
    ctx.log(`chat outbox: ${entry.platform} ${entry.purpose} part dropped, outcome unknown`);
    if (entry.parts.length === 0) {
      removeFile(file);
      return "next";
    }
    setWait(entry, at, 0, retry.afterMs);
    rewriteEntry(file, entry);
    return "again";
  }
  const resend = partsToRepeat(retry);
  entry.parts = resend ? [...resend, ...entry.parts.slice(1)] : entry.parts;
  delete entry.inFlight;
  setWait(entry, at, UNKNOWN_TERMS_MS[entry.unknownTries - 1], retry.afterMs);
  rewriteEntry(file, entry);
  return "next";
}

/**
 * Settles the outcome of one send: success advances the entry, a refusal for good drops the refused part and keeps the parts
 * after it in order (a series that stopped at the refused part leaves them as `retry.unsent`), or drops the whole entry when
 * the chat refused it as a whole, and a failure that may be repeated sets its term.
 */
async function settlePart(
  file: string,
  entry: ChatEntry,
  part: PartResult,
  config: ChatPlatformConfig,
  at: number,
  ctx: Context,
): Promise<"again" | "next" | "stop"> {
  registerParts(entry, part.messageIds, at);
  if (part.success) {
    ctx.report.sent += 1;
    if (entry.alert !== undefined) recordAlertPart(entry, entry.alert, part, at, ctx);
    const retries = entry.attempts + entry.unknownTries;
    if (retries > 0) ctx.log(`chat outbox: ${entry.platform} ${entry.purpose} sent after ${retries} retries`);
    return advance(file, entry, entry.parts.slice(1), at);
  }
  // Refused for the whole chat: the parts left would be refused too, so the entry ends here, with one log line.
  if (part.refusal === "chat") {
    ctx.report.dropped += 1;
    removeFile(file);
    ctx.log(`chat outbox: ${entry.platform} ${entry.purpose} chat refused, entry dropped`);
    return "next";
  }
  // Refused for this part only, with or without `retry`: the part is dropped, and the parts after it, the ones a series left
  // unsent first, are sent on. A failure with neither hint is dropped the same way.
  if (part.retry === undefined || part.refusal === "part") {
    ctx.report.dropped += 1;
    const unsent = part.retry === undefined ? [] : (partsToRepeat(part.retry) ?? []);
    ctx.log(`chat outbox: ${entry.platform} ${entry.purpose} part refused, dropped`);
    return advance(file, entry, [...unsent, ...entry.parts.slice(1)], at);
  }
  return settleFailure(file, entry, part.retry, config, ctx.now(), ctx);
}

/** Whether a newer session-idle notice of the same session and chat is queued. */
function hasNewerIdle(entry: ChatEntry): boolean {
  return listChatFiles().some((file) => {
    const read = readEntryFile(file);
    return (
      read.kind === "entry" &&
      read.entry.event === "session-idle" &&
      read.entry.ownerSessionId === entry.ownerSessionId &&
      read.entry.platform === entry.platform &&
      read.entry.target === entry.target &&
      Date.parse(read.entry.queuedAt) > Date.parse(entry.queuedAt)
    );
  });
}

/** Sends the first part of one due entry, or drops the entry when it must not be sent. */
async function sendEntry(stored: Stored, group: HeldGroup, ctx: Context): Promise<"again" | "next" | "stop"> {
  const { file, entry } = stored;
  const at = ctx.now();
  if (ageOf(entry, at) > ENTRY_MAX_AGE_MS) {
    if (expireEntry(file, entry)) ctx.report.dropped += 1;
    return "next";
  }
  // A session that went off the record sends nothing, queued copies included.
  if (entry.sessionIds.some((id) => offRecordMarkerExists(id))) {
    ctx.report.dropped += 1;
    removeFile(file);
    return "next";
  }
  if (entry.event === "session-idle" && hasNewerIdle(entry)) {
    ctx.report.dropped += 1;
    removeFile(file);
    return "next";
  }
  if (entry.inFlight) {
    // An earlier request had no answer (the worker died during it): its part may already be in the chat.
    return settleFailure(file, entry, { delivered: "unknown" }, undefined, at, ctx);
  }
  const config = sendableConfig(entry);
  if (config === undefined || !holdsGroupLock(group)) return "stop";
  // A question answered or closed since it was queued is not sent: its record is gone, or holds another question's id.
  if (entry.alert !== undefined && !isAlertOpen(entry.alert.subject, entry.alert.id)) {
    ctx.report.dropped += 1;
    removeFile(file);
    return "next";
  }
  // Written before the request: a worker that dies during it leaves the part marked as unknown. A write that fails throws,
  // so nothing is sent; a file removed meanwhile is not sent either.
  entry.inFlight = true;
  if (!rewriteEntry(file, entry)) return "next";
  const part = await sendPart(entry, config, at);
  return settlePart(file, entry, part, config, ctx.now(), ctx);
}

/**
 * Sends the due entries of one held chat target, oldest first, until the target waits or fails. A reply that is not due yet
 * holds the replies behind it; an alert does not hold anything.
 */
async function drainGroup(group: HeldGroup, ctx: Context): Promise<void> {
  for (;;) {
    if (!holdsGroupLock(group)) return;
    const at = ctx.now();
    const entries = groupEntries(group.platform, group.target);
    if (refusedNow(entries, at) || groupHoldUntil(entries) > at) return;
    let next: Stored | undefined;
    let repliesHeld = false;
    for (const stored of entries) {
      if (sendableConfig(stored.entry) === undefined) continue;
      if (stored.entry.purpose === "reply") {
        if (repliesHeld) continue;
        if (Date.parse(stored.entry.dueAt) > at) {
          repliesHeld = true;
          continue;
        }
      } else if (Date.parse(stored.entry.dueAt) > at) {
        continue;
      }
      next = stored;
      break;
    }
    if (next === undefined) return;
    if ((await sendEntry(next, group, ctx)) === "stop") return;
  }
}

/**
 * Moves the entries of a target that are older than a day to expired/, without sending them. A disk error throws to the run,
 * which skips the target for the rest of the run (runPass), so the same entry is not retried in a loop.
 */
function expireOld(entries: Stored[], ctx: Context): void {
  const at = ctx.now();
  for (const { file, entry } of entries) {
    if (ageOf(entry, at) <= ENTRY_MAX_AGE_MS) continue;
    if (expireEntry(file, entry)) ctx.report.dropped += 1;
  }
}

/** The seconds until the nearest sendable entry of a held target is due, at most MAX_SLEEP_MS. */
function nextWaitMs(held: Map<string, HeldGroup>, ctx: Context): number {
  const now = ctx.now();
  let wait = MAX_SLEEP_MS;
  for (const group of held.values()) {
    const entries = groupEntries(group.platform, group.target);
    if (refusedNow(entries, now)) continue;
    const hold = groupHoldUntil(entries);
    // Only the first sendable reply counts: the replies behind it wait for it, and a later one may be due already.
    let firstReply = true;
    for (const stored of entries) {
      if (sendableConfig(stored.entry) === undefined) continue;
      if (stored.entry.purpose === "reply") {
        if (!firstReply) continue;
        firstReply = false;
      }
      wait = Math.min(wait, Math.max(1, Math.max(Date.parse(stored.entry.dueAt), hold) - now));
    }
  }
  return wait;
}

interface PassResult {
  /** A target was emptied and released: the queue is read again. */
  released: boolean;
  /** A target with sendable entries could not be locked. */
  busy: boolean;
  waitMs: number;
}

/** The code of a file error, or a fixed word for any other error: the log names the reason without a path. */
function reasonOf(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" ? code : "unexpected error";
}

/**
 * One look at the queue: takes the locks it needs, moves old entries out, sends what is due. A target whose files cannot be
 * written or removed is logged with the reason, its lock is released, and it is skipped for the rest of the run; the other
 * targets go on. The queue listing and the sweep of expired copies still throw: they are not a target's own files.
 */
async function runPass(held: Map<string, HeldGroup>, ctx: Context): Promise<PassResult> {
  const at = ctx.now();
  sweepExpired(at);
  sweepLeftovers(chatDir(), at);
  sweepLeftovers(join(chatDir(), EXPIRED_DIR), at);
  const groups = new Map<string, Stored[]>();
  for (const stored of readQueue()) {
    const key = groupKey(stored.entry.platform, stored.entry.target);
    groups.set(key, [...(groups.get(key) ?? []), stored]);
  }
  let busy = false;
  let released = false;
  for (const [key, entries] of groups) {
    if (ctx.skipped.has(key)) continue;
    const { platform, target } = entries[0].entry;
    let group = held.get(key);
    try {
      if (group === undefined) {
        const sendable = !refusedNow(entries, at) && entries.some((stored) => sendableConfig(stored.entry) !== undefined);
        const expired = entries.some((stored) => ageOf(stored.entry, at) > ENTRY_MAX_AGE_MS);
        if (!sendable && !expired) continue;
        const taken = takeGroupLock(platform, target);
        if (taken === null) {
          busy = busy || sendable;
          continue;
        }
        group = taken;
        held.set(key, group);
      }
      if (!holdsGroupLock(group)) {
        held.delete(key);
        closeHandle(group.handle);
        continue;
      }
      expireOld(entries, ctx);
      await drainGroup(group, ctx);
      if (!holdsGroupLock(group)) {
        held.delete(key);
        closeHandle(group.handle);
        continue;
      }
      if (hasSendable(platform, target, ctx.now())) continue;
      held.delete(key);
      releaseGroupLock(group);
      released = true;
    } catch (error) {
      ctx.skipped.add(key);
      ctx.log(`chat outbox: ${platform} target skipped for this run, ${reasonOf(error)}`);
      if (group !== undefined) {
        held.delete(key);
        try {
          releaseGroupLock(group);
        } catch {
          closeHandle(group.handle);
        }
      }
    }
  }
  for (const [key, group] of held) {
    if (groups.has(key)) continue;
    held.delete(key);
    releaseGroupLock(group);
    released = true;
  }
  return { released, busy, waitMs: nextWaitMs(held, ctx) };
}

/**
 * Notes the questions closed since the last call, taking them out of the list first, so each question is noted once. A
 * failure is logged and does not stop the queue.
 */
async function noteClosed(ctx: Context): Promise<void> {
  const closed = ctx.closed.splice(0);
  if (closed.length === 0) return;
  try {
    await noteSettled(closed, "closed");
  } catch {
    ctx.log("notify: the notes of closed open questions could not be sent");
  }
}

/**
 * Sends the queued chat messages. Takes one lock per chat target that has sendable entries, sleeps until the next one
 * is due (at most five seconds) and returns once it holds no lock. With `once`, one pass only; the locks are released
 * and the entries stay queued. The questions a pass closed are noted before the worker sleeps. Releases its locks before
 * it rejects on an unexpected error.
 */
export async function runChatOutbox(options: ChatOutboxOptions = {}): Promise<ChatDrainReport> {
  const report: ChatDrainReport = { sent: 0, dropped: 0, pending: 0, busy: false };
  if (!chatOutboxEnabled()) return { ...report, pending: listChatFiles().length };
  const ctx: Context = { now: options.now ?? Date.now, log: await loadLog(), report, closed: [], skipped: new Set() };
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const held = new Map<string, HeldGroup>();
  try {
    for (;;) {
      const pass = await runPass(held, ctx);
      await noteClosed(ctx);
      if (options.once) {
        report.busy = held.size === 0 && pass.busy;
        break;
      }
      if (held.size > 0) {
        await sleep(pass.waitMs);
        continue;
      }
      if (pass.released) continue;
      report.busy = pass.busy;
      break;
    }
  } finally {
    for (const group of held.values()) releaseGroupLock(group);
    held.clear();
    report.pending = listChatFiles().length;
    // Questions closed by a pass that threw before its note: the locks are released, so the notes go out now.
    await noteClosed(ctx);
  }
  return report;
}

