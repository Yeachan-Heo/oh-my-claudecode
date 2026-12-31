/**
 * Reply sources of the connector: Telegram getUpdates (text replies and button presses), Discord channel messages, and
 * Slack Socket Mode envelopes. Each one turns a platform event into a buffer record that names the platform message it
 * answers. The agent never talks to these platforms; it reads the records through the connector.
 */

import { readFileSync } from "node:fs";
import { writeSecureJson } from "../notifications/platforms/secure-json.js";
import type { DiscordBotNotificationConfig, SlackBotNotificationConfig, TelegramNotificationConfig } from "../notifications/types.js";
import type { NewInboundRecord, InboundBuffer } from "./inbound-buffer.js";

const TELEGRAM_API = "https://api.telegram.org";
const DISCORD_API = "https://discord.com/api/v10";
const SLACK_API = "https://slack.com/api";
const REQUEST_TIMEOUT_MS = 40_000;
const IDLE_MS = 3_000;
const RETRY_MS = [2_000, 5_000, 15_000, 60_000];

type FetchLike = typeof fetch;

const str = (value: unknown): string => (value === undefined || value === null ? "" : String(value));

/** The signal of one platform request: its own time limit, and the shutdown signal when there is one. */
function requestSignal(shutdown?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return shutdown ? AbortSignal.any([shutdown, timeout]) : timeout;
}

/** One Telegram update as a reply record, or null when it is not a reply in the configured chat. */
export function telegramRecord(update: unknown, chatId: string): NewInboundRecord | null {
  const item = update as {
    message?: { message_id?: unknown; chat?: { id?: unknown }; from?: { id?: unknown; username?: unknown }; text?: unknown; reply_to_message?: { message_id?: unknown } };
    callback_query?: { from?: { id?: unknown; username?: unknown }; data?: unknown; message?: { message_id?: unknown; chat?: { id?: unknown } } };
  };
  if (item.callback_query) {
    const press = item.callback_query;
    if (str(press.message?.chat?.id) !== chatId || press.message?.message_id === undefined) return null;
    return {
      platform: "telegram",
      chat: chatId,
      reply_to_message_id: str(press.message.message_id),
      sender: str(press.from?.username),
      sender_id: str(press.from?.id),
      text: str(press.data),
    };
  }
  const message = item.message;
  if (!message || message.reply_to_message?.message_id === undefined) return null;
  if (str(message.chat?.id) !== chatId) return null;
  return {
    platform: "telegram",
    chat: chatId,
    reply_to_message_id: str(message.reply_to_message.message_id),
    sender: str(message.from?.username),
    sender_id: str(message.from?.id),
    text: str(message.text),
  };
}

/** One Discord message as a reply record, or null when it does not reference another message. */
export function discordRecord(message: unknown, channelId: string): NewInboundRecord | null {
  const item = message as {
    channel_id?: unknown;
    content?: unknown;
    author?: { id?: unknown; username?: unknown };
    message_reference?: { message_id?: unknown };
  };
  if (item.message_reference?.message_id === undefined) return null;
  return {
    platform: "discord",
    chat: channelId,
    reply_to_message_id: str(item.message_reference.message_id),
    sender: str(item.author?.username),
    sender_id: str(item.author?.id),
    text: str(item.content),
  };
}

/** Slack Socket Mode: acknowledges the envelope, and hands a thread reply in the configured channel to onRecord as a reply record. */
export function handleSlackEnvelope(envelope: unknown, channelId: string, onRecord: (record: NewInboundRecord) => void): string | undefined {
  const item = envelope as {
    envelope_id?: unknown;
    payload?: { event?: { type?: unknown; text?: unknown; user?: unknown; channel?: unknown; thread_ts?: unknown; bot_id?: unknown } };
  };
  const event = item.payload?.event;
  if (event?.type === "message" && event.thread_ts !== undefined && event.bot_id === undefined && str(event.channel) === channelId) {
    onRecord({
      platform: "slack",
      chat: str(event.channel),
      reply_to_message_id: str(event.thread_ts),
      sender: str(event.user),
      sender_id: str(event.user),
      text: str(event.text),
    });
  }
  return typeof item.envelope_id === "string" ? JSON.stringify({ envelope_id: item.envelope_id }) : undefined;
}

export interface TelegramPollResult {
  records: NewInboundRecord[];
  nextOffset: number;
}

/**
 * Tells Telegram that a button press was received, so the button stops waiting. Best effort: a failure is ignored,
 * because the press is already recorded and an unanswered button only keeps its spinner.
 */
async function answerCallbackQuery(options: { token: string; fetchImpl?: FetchLike; signal?: AbortSignal }, callbackQueryId: string): Promise<void> {
  try {
    await (options.fetchImpl ?? fetch)(`${TELEGRAM_API}/bot${options.token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ callback_query_id: callbackQueryId }),
      signal: requestSignal(options.signal),
    });
  } catch {
    // Ignored on purpose, see above.
  }
}

/** One getUpdates call from `offset`. nextOffset is one past the last update seen, so a restart does not repeat it. */
export async function pollTelegram(options: {
  token: string;
  chatId: string;
  offset: number;
  timeoutSeconds?: number;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<TelegramPollResult> {
  const params = new URLSearchParams({
    offset: String(options.offset),
    timeout: String(options.timeoutSeconds ?? 0),
    allowed_updates: JSON.stringify(["message", "callback_query"]),
  });
  const response = await (options.fetchImpl ?? fetch)(`${TELEGRAM_API}/bot${options.token}/getUpdates?${params}`, {
    signal: requestSignal(options.signal),
  });
  if (!response.ok) throw new Error(`telegram getUpdates: HTTP ${response.status}`);
  const body = (await response.json()) as {
    result?: Array<{ update_id: number; callback_query?: { id?: unknown; message?: { chat?: { id?: unknown } } } }>;
  };
  const updates = Array.isArray(body.result) ? body.result : [];
  let nextOffset = options.offset;
  const records: NewInboundRecord[] = [];
  for (const update of updates) {
    nextOffset = Math.max(nextOffset, update.update_id + 1);
    const press = update.callback_query;
    if (press && press.id !== undefined && str(press.message?.chat?.id) === options.chatId) {
      await answerCallbackQuery(options, str(press.id));
    }
    const record = telegramRecord(update, options.chatId);
    if (record) records.push(record);
  }
  return { records, nextOffset };
}

export interface DiscordPollResult {
  records: NewInboundRecord[];
  lastId: string;
}

/**
 * Messages in the channel newer than `after`, oldest first. lastId is the newest id seen. Without `after` (a first start)
 * the poll reads only the newest message and returns no records, so the history is not replayed.
 */
export async function pollDiscord(options: {
  token: string;
  channelId: string;
  after?: string;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}): Promise<DiscordPollResult> {
  const after = options.after;
  const query = after === undefined ? "limit=1" : `after=${encodeURIComponent(after)}&limit=100`;
  const url = `${DISCORD_API}/channels/${encodeURIComponent(options.channelId)}/messages?${query}`;
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers: { Authorization: `Bot ${options.token}` },
    signal: requestSignal(options.signal),
  });
  if (!response.ok) throw new Error(`discord messages: HTTP ${response.status}`);
  const messages = (await response.json()) as Array<{ id: string }>;
  if (after === undefined) {
    return { records: [], lastId: messages.reduce((max, message) => (BigInt(message.id) > BigInt(max) ? message.id : max), "0") };
  }
  let lastId = after;
  const records: NewInboundRecord[] = [];
  for (const message of [...messages].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))) {
    if (BigInt(message.id) > BigInt(lastId || "0")) lastId = message.id;
    const record = discordRecord(message, options.channelId);
    if (record) records.push(record);
  }
  return { records, lastId };
}

export interface PlatformSourcesOptions {
  telegram?: TelegramNotificationConfig;
  discord?: DiscordBotNotificationConfig;
  slack?: SlackBotNotificationConfig;
  buffer: InboundBuffer;
  /** Stores the polling offsets, so a restart continues where it stopped. */
  cursorFile: string;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: FetchLike;
  /** Global WebSocket (Node 22+); Slack Socket Mode is not started without one. */
  WebSocketImpl?: new (url: string) => WebSocketLike;
}

/** The subset of the WebSocket API that Socket Mode uses. */
export interface WebSocketLike {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

interface Cursors {
  telegram?: number;
  discord?: string;
}

function readCursors(file: string): Cursors {
  try {
    return JSON.parse(readFileSync(file, "utf-8")) as Cursors;
  } catch {
    return {};
  }
}

function saveCursors(file: string, cursors: Cursors): void {
  writeSecureJson(file, cursors);
}

/** Writes one cursor onto the file as it is now: the other source may have moved its own cursor during a long poll. */
function updateCursor<K extends keyof Cursors>(file: string, key: K, value: NonNullable<Cursors[K]>): void {
  saveCursors(file, { ...readCursors(file), [key]: value });
}

function sleepFor(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Runs one loop per configured source until the signal aborts. A failing source retries with growing pauses. */
export async function runPlatformSources(options: PlatformSourcesOptions): Promise<void> {
  const loops: Promise<void>[] = [];
  const { signal, log, buffer, cursorFile } = options;
  if (options.telegram?.enabled && options.telegram.botToken && options.telegram.chatId) {
    const telegram = options.telegram;
    loops.push(
      loop("telegram", signal, log, async () => {
        const cursors = readCursors(cursorFile);
        const result = await pollTelegram({
          token: telegram.botToken,
          chatId: telegram.chatId,
          offset: cursors.telegram ?? 0,
          timeoutSeconds: 25,
          fetchImpl: options.fetchImpl,
          signal,
        });
        for (const record of result.records) buffer.append(record);
        if (result.nextOffset !== (cursors.telegram ?? 0)) updateCursor(cursorFile, "telegram", result.nextOffset);
      }),
    );
  }
  const discordToken = options.discord?.botToken;
  const discordChannel = options.discord?.channelId;
  if (options.discord?.enabled && discordToken && discordChannel) {
    loops.push(
      loop("discord", signal, log, async () => {
        const cursors = readCursors(cursorFile);
        const result = await pollDiscord({
          token: discordToken,
          channelId: discordChannel,
          after: cursors.discord,
          fetchImpl: options.fetchImpl,
          signal,
        });
        for (const record of result.records) buffer.append(record);
        // An empty channel answers "0", which is a position too: it is saved, so the first reply after it is read.
        if (result.lastId !== cursors.discord) updateCursor(cursorFile, "discord", result.lastId);
        await sleepFor(IDLE_MS, signal);
      }),
    );
  }
  if (options.slack?.enabled && options.slack.appToken && options.WebSocketImpl) {
    loops.push(
      runSlackSocket({
        appToken: options.slack.appToken,
        channelId: options.slack.channelId ?? "",
        buffer,
        signal,
        log,
        fetchImpl: options.fetchImpl,
        WebSocketImpl: options.WebSocketImpl,
      }),
    );
  } else if (options.slack?.enabled && options.slack.appToken) {
    log("WARN: Slack Socket Mode is not started: it needs a global WebSocket (Node 22 or later)");
  }
  await Promise.all(loops);
}

async function loop(name: string, signal: AbortSignal, log: (message: string) => void, step: (connected: () => void) => Promise<void>): Promise<void> {
  let failures = 0;
  // A step calls connected() once its service answers; the pause before the next try starts again from the first value.
  const connected = (): void => {
    failures = 0;
  };
  while (!signal.aborted) {
    try {
      await step(connected);
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: relay ${name} source failed: ${error instanceof Error ? error.message : String(error)}`);
      await sleepFor(RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)], signal);
    }
  }
}

/** Socket Mode: opens a connection with the app token, acknowledges every envelope, and reconnects after a loss. */
async function runSlackSocket(options: {
  appToken: string;
  channelId: string;
  buffer: InboundBuffer;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: FetchLike;
  WebSocketImpl: new (url: string) => WebSocketLike;
}): Promise<void> {
  await loop("slack", options.signal, options.log, async (connected) => {
    const response = await (options.fetchImpl ?? fetch)(`${SLACK_API}/apps.connections.open`, {
      method: "POST",
      headers: { Authorization: `Bearer ${options.appToken}` },
      signal: requestSignal(options.signal),
    });
    const body = (await response.json()) as { ok?: boolean; url?: string; error?: string };
    if (!body.ok || !body.url) throw new Error(`slack apps.connections.open: ${body.error ?? `HTTP ${response.status}`}`);
    // An abort that already happened fires no listener, so the socket below would never be closed.
    if (options.signal.aborted) return;
    await new Promise<void>((resolve) => {
      const socket = new options.WebSocketImpl(body.url!);
      socket.onopen = () => connected();
      const finish = (): void => {
        options.signal.removeEventListener("abort", finish);
        socket.close();
        resolve();
      };
      options.signal.addEventListener("abort", finish, { once: true });
      socket.onmessage = (event) => {
        // A throw inside an event callback ends the process. The failed envelope is left unacknowledged.
        try {
          const ack = handleSlackEnvelope(JSON.parse(String(event.data)), options.channelId, (record) => options.buffer.append(record));
          if (ack !== undefined) socket.send(ack);
        } catch (error) {
          options.log(`WARN: relay slack message failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      socket.onclose = () => {
        options.signal.removeEventListener("abort", finish);
        resolve();
      };
      socket.onerror = () => options.log("WARN: relay slack socket error");
    });
    if (!options.signal.aborted) throw new Error("slack socket closed");
  });
}
