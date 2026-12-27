/**
 * Signal adapter over the HTTP daemon of signal-cli (`signal-cli daemon --http`). Inbound messages arrive as
 * server-sent events on /api/v1/events; outbound messages are JSON-RPC `send` calls on /api/v1/rpc.
 * Settings come from the environment: OMC_SIGNAL_ACCOUNT (the linked number, required), OMC_SIGNAL_RECIPIENT (the
 * number notifications go to), OMC_SIGNAL_BASE_URL (default http://127.0.0.1:8080), OMC_SIGNAL_SELF_CHAT=1 (Note to
 * Self only). Group messages are ignored. Sender admission (pairing, OMC_SIGNAL_ALLOWED_USERS) is the caller's gate.
 * The self-chat rules and the event shape follow letta-code src/channels/signal (Apache-2.0).
 */

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

/** Signal accepts one message of this size; longer text is sent as several messages. */
export const SIGNAL_MAX_MESSAGE_CHARS = 8000;
const DEFAULT_BASE_URL = "http://127.0.0.1:8080";
/** A signal-cli request that gets no answer is abandoned after this long, so the hook process can exit. */
const RPC_TIMEOUT_MS = 10_000;
/** Reconnect pauses after a failed subscribe, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** A message this account sent is recognised as an echo for this long. */
const ECHO_TTL_MS = 20 * 60 * 1000;
const ECHO_LIMIT = 5000;

export interface SignalSettings {
  baseUrl: string;
  account: string;
  recipient?: string;
  selfChat: boolean;
}

export function signalSettings(env: NodeJS.ProcessEnv = process.env): SignalSettings | null {
  const account = env.OMC_SIGNAL_ACCOUNT?.trim();
  if (!account) return null;
  return {
    baseUrl: (env.OMC_SIGNAL_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, ""),
    account,
    recipient: env.OMC_SIGNAL_RECIPIENT?.trim() || undefined,
    selfChat: env.OMC_SIGNAL_SELF_CHAT === "1",
  };
}

/** Split text into sends of at most SIGNAL_MAX_MESSAGE_CHARS characters, never inside a code point. */
export function splitForSignal(text: string): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += SIGNAL_MAX_MESSAGE_CHARS) {
    parts.push(characters.slice(i, i + SIGNAL_MAX_MESSAGE_CHARS).join(""));
  }
  return parts.length > 0 ? parts : [""];
}

/**
 * Timestamps of messages sent, so their echoes are not injected back. The records are shared by the hook process that
 * sends and the listener process that receives the echoes, so they cannot be kept in memory.
 */
function signalSentPath(): string {
  return getGlobalOmcStatePath("notify", "signal-sent.json");
}

/**
 * One record file per sent timestamp, in the directory named after the sent file. Each send writes only its own file
 * (atomically), so two processes never rewrite each other's entries.
 */
function sentDirOf(file: string): string {
  return `${file}.d`;
}

function sentRecordOf(file: string, timestamp: string): string {
  return join(sentDirOf(file), `${timestamp}.json`);
}

/** The time a message was sent, or undefined when there is no readable record. */
function readSentAt(file: string): number | undefined {
  try {
    const sentAt = asRecord(JSON.parse(readFileSync(file, "utf-8")))?.sentAt;
    return typeof sentAt === "number" ? sentAt : undefined;
  } catch {
    return undefined;
  }
}

/** Removes records older than the echo window, then the oldest ones beyond ECHO_LIMIT. */
function pruneSent(dir: string, now: number): void {
  const kept: { path: string; sentAt: number }[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const modified = statSync(path).mtimeMs;
    if (now - modified >= ECHO_TTL_MS) {
      unlinkSync(path);
    } else {
      kept.push({ path, sentAt: modified });
    }
  }
  kept.sort((a, b) => b.sentAt - a.sentAt);
  for (const stale of kept.slice(ECHO_LIMIT)) unlinkSync(stale.path);
}

function rememberSent(file: string, timestamp: string, now: number): void {
  // The record is written after the send returns: a sync event that reaches the listener first is not recognised.
  writeSecureJson(sentRecordOf(file, timestamp), { sentAt: now });
  pruneSent(sentDirOf(file), now);
}

function isRecentlySent(file: string, timestamp: string, now: number): boolean {
  const sentAt = readSentAt(sentRecordOf(file, timestamp));
  return sentAt !== undefined && now - sentAt < ECHO_TTL_MS;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Signal sends identify a recipient by its E.164 number; the same number is the account in self-chat. */
function isAccount(value: unknown, account: string): boolean {
  return nonEmptyText(value) === account;
}

async function rpcCall(
  settings: SignalSettings,
  method: string,
  params: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  const response = await fetchImpl(`${settings.baseUrl}/api/v1/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, params: { account: settings.account, ...params }, id: randomUUID() }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = asRecord(await response.json());
  const error = asRecord(body?.error);
  if (error) throw new Error(`signal-cli ${method} failed: ${nonEmptyText(error.message) ?? "error"}`);
  return body?.result;
}

/** The timestamp signal-cli returns for a sent message; it is the message id used for correlation. */
function sentTimestampOf(result: unknown): string {
  if (typeof result === "number") return String(result);
  const timestamp = asRecord(result)?.timestamp;
  if (typeof timestamp === "number") return String(timestamp);
  throw new Error("signal-cli send returned no timestamp");
}

/** Send the payload as one or more messages to the recipient; stops at the first failed send. */
export async function sendSignal(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  sentFile: string = signalSentPath(),
): Promise<NotificationResult> {
  const settings = signalSettings(env);
  if (!settings) {
    return { platform: "signal", success: false, error: "OMC_SIGNAL_ACCOUNT is not set" };
  }
  if (!settings.recipient) {
    return { platform: "signal", success: false, error: "OMC_SIGNAL_RECIPIENT is not set" };
  }
  if (settings.selfChat && settings.recipient !== settings.account) {
    return { platform: "signal", success: false, error: "self-chat mode sends only to the linked account" };
  }
  let messageId: string | undefined;
  for (const part of splitForSignal(payload.message)) {
    let sent: string;
    try {
      sent = sentTimestampOf(await rpcCall(settings, "send", { recipient: [settings.recipient], message: part }, fetchImpl));
    } catch (error) {
      return { platform: "signal", success: false, error: `signal send failed: ${String(error)}` };
    }
    // The echo record is bookkeeping: a failed write must not fail a delivered part or cut the remaining parts.
    try {
      rememberSent(sentFile, sent, Date.now());
    } catch {
      // Without the record the echo of this part may be injected back once; the send result stands.
    }
    if (messageId === undefined) messageId = sent;
  }
  return { platform: "signal", success: true, messageId };
}

/**
 * The inbound message of one receive event, or null when the event is not a message to hand on: another account's
 * event, an echo of this account, a group message, or (in self-chat mode) anything but a note to self.
 */
export function signalMessageFromEvent(
  data: string,
  settings: SignalSettings,
  now: number = Date.now(),
  sentFile: string = signalSentPath(),
): InboundMessage | null {
  const root = asRecord(parseJson(data));
  const envelope = asRecord(root?.envelope);
  if (!envelope) return null;
  if (root?.account !== undefined && !isAccount(root.account, settings.account)) return null;

  let sender: string | undefined;
  let timestamp: unknown;
  let dataMessage: Record<string, unknown> | undefined;
  const sentMessage = asRecord(asRecord(envelope.syncMessage)?.sentMessage);
  if (sentMessage) {
    // This account sent a message from another linked device: only a note to self counts, in self-chat mode.
    if (!settings.selfChat) return null;
    if (!isAccount(sentMessage.destination, settings.account) && !isAccount(sentMessage.destinationNumber, settings.account)) {
      return null;
    }
    sender = settings.account;
    timestamp = sentMessage.timestamp ?? envelope.timestamp;
    dataMessage = sentMessage;
  } else {
    dataMessage = asRecord(envelope.dataMessage);
    if (!dataMessage) return null;
    sender = nonEmptyText(envelope.sourceNumber);
    timestamp = envelope.timestamp;
    const fromThisAccount = sender === settings.account;
    if (fromThisAccount !== settings.selfChat) return null;
  }
  if (dataMessage.groupInfo !== undefined && dataMessage.groupInfo !== null) return null;
  if (sender === undefined || typeof timestamp !== "number") return null;
  if (isRecentlySent(sentFile, String(timestamp), now)) return null;

  const quote = asRecord(dataMessage.quote);
  return {
    platform: "signal",
    chat: sender,
    senderId: sender,
    sender,
    messageId: `${timestamp}:${sender}`,
    replyTo: typeof quote?.id === "number" ? String(quote.id) : undefined,
    text: typeof dataMessage.message === "string" ? dataMessage.message : "",
  };
}

/** A data message whose envelope has no sourceNumber: there is no number to answer, so it is not delivered. */
function lacksSenderNumber(data: string, settings: SignalSettings): boolean {
  const root = asRecord(parseJson(data));
  const envelope = asRecord(root?.envelope);
  return (
    envelope !== undefined &&
    (root?.account === undefined || isAccount(root.account, settings.account)) &&
    envelope.syncMessage === undefined &&
    asRecord(envelope.dataMessage) !== undefined &&
    nonEmptyText(envelope.sourceNumber) === undefined
  );
}

function parseJson(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export interface SignalInboundOptions {
  settings: SignalSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  /** The file of sent timestamps; the default is the shared OMC state file. */
  sentFile?: string;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Read server-sent events and hand the data of each "receive" event to onData. */
async function readEvents(body: ReadableStream<Uint8Array>, onData: (data: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffered = "";
  let eventName: string | undefined;
  let dataLines: string[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline).replace(/\r$/, "");
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
      if (line === "") {
        if (dataLines.length > 0 && (eventName === undefined || eventName === "receive")) onData(dataLines.join("\n"));
        eventName = undefined;
        dataLines = [];
        continue;
      }
      if (line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "event") eventName = value;
      else if (field === "data") dataLines.push(value);
    }
  }
}

/**
 * Keep one event subscription open until the signal aborts. A failed subscribe or a broken stream is logged and
 * reconnected after RETRY_DELAYS_MS.
 */
export async function runSignalInbound(options: SignalInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const url = `${settings.baseUrl}/api/v1/events?account=${encodeURIComponent(settings.account)}`;
  let failures = 0;
  while (!signal.aborted) {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: { Accept: "text/event-stream" }, signal });
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: signal subscribe failed: ${String(error)}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    if (!response.ok || !response.body) {
      log(`WARN: signal subscribe returned HTTP ${response.status}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    failures = 0;
    try {
      await readEvents(response.body, (data) => {
        const message = signalMessageFromEvent(data, settings, Date.now(), options.sentFile);
        if (message) onMessage(message);
        else if (lacksSenderNumber(data, settings)) {
          log("WARN: signal message without a sender number was not delivered");
        }
      });
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: signal stream interrupted: ${String(error)}`);
    }
    // A stream that ends on its own is reopened after the first pause, never in a tight loop.
    await sleep(RETRY_DELAYS_MS[0], signal);
  }
}

export const signalAdapter: PlatformAdapter = {
  id: "signal",
  send: (payload) => sendSignal(payload),
  async startInbound(onMessage, signal, log) {
    const settings = signalSettings();
    if (!settings) return;
    await runSignalInbound({ settings, onMessage, signal, log });
  },
};
