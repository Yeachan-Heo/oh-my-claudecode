/**
 * LINE adapter: receives chat messages on a webhook (POST /line/webhook on 127.0.0.1:8646) and sends notifications
 * with the Messaging API. Settings come from the environment: OMC_LINE_CHANNEL_ACCESS_TOKEN, OMC_LINE_CHANNEL_SECRET
 * (X-Line-Signature is the base64 HMAC-SHA256 of the body), OMC_LINE_HOME_CHANNEL (push target of notifications that
 * answer no waiting message), OMC_LINE_ALLOWED_GROUPS (group and room ids; groups and rooms are accepted only from this
 * list), OMC_LINE_SLOW_RESPONSE_THRESHOLD (seconds before the "Get answer" button, default 45, 0 disables the button).
 *
 * A message is answered with its reply token, which is single-use and lasts about a minute. A slow answer shows a
 * button instead; tapping it delivers the answer with the token of the postback. The Push API is the fallback when no
 * token is left. Each waiting message is an entry in a state file shared by the hook process (sendLine) and the
 * listener (runLineInbound): PENDING -> READY -> DELIVERING -> DELIVERED, or ERROR when no delivery succeeded. Whoever
 * delivers an answer claims it first (READY -> DELIVERING), so the hook and the listener never send the same answer twice.
 * An entry is kept for an hour after its last change. An entry is made only for a message the daemon accepted into a
 * route, and it names that route's session: a session-idle answers the oldest waiting entry of its own session and nothing
 * else. Reply tokens are kept in the listener's memory only.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { lockPathFor, withFileLockSync } from "../../lib/file-lock.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

export const LINE_WEBHOOK_PORT = 8646;
const WEBHOOK_PATH = "/line/webhook";
const LINE_API = "https://api.line.me/v2/bot/message";
const DEFAULT_SLOW_RESPONSE_SECONDS = 45;
/** A reply token lasts about a minute; the margin keeps a reply from going out with an expired token. */
export const REPLY_TOKEN_MAX_AGE_MS = 55_000;
/** LINE accepts at most five message objects per reply or push, each text of at most 5000 characters. */
const LINE_MAX_BUBBLE_CHARS = 5000;
const LINE_MAX_BUBBLES = 5;
const MAX_BODY_BYTES = 1024 * 1024;
const POSTBACK_PREFIX = "omc-line:";
const ENTRY_RETENTION_MS = 60 * 60 * 1000;
const STATE_LOCK_TIMEOUT_MS = 5_000;
const TICK_MS = 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const BUTTON_TEXT = "Still thinking. Tap below to fetch the answer when it is ready.";
const BUTTON_LABEL = "Get answer";
const STILL_THINKING_TEXT = "Still thinking. Tap again when the answer is ready.";
const ALREADY_REPLIED_TEXT = "Already replied.";
const EXPIRED_TEXT = "That request has expired. Send your message again.";

export interface LineSettings {
  accessToken?: string;
  channelSecret?: string;
  homeChannel?: string;
  allowedGroups: string[];
  /** Milliseconds before the answer button is offered; 0 disables the button. */
  slowResponseMs: number;
}

export function lineSettings(env: NodeJS.ProcessEnv = process.env): LineSettings {
  const threshold = env.OMC_LINE_SLOW_RESPONSE_THRESHOLD?.trim() ?? "";
  const seconds = /^\d+$/.test(threshold) ? Number(threshold) : DEFAULT_SLOW_RESPONSE_SECONDS;
  return {
    accessToken: env.OMC_LINE_CHANNEL_ACCESS_TOKEN?.trim() || undefined,
    channelSecret: env.OMC_LINE_CHANNEL_SECRET?.trim() || undefined,
    homeChannel: env.OMC_LINE_HOME_CHANNEL?.trim() || undefined,
    allowedGroups: (env.OMC_LINE_ALLOWED_GROUPS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== ""),
    slowResponseMs: seconds * 1000,
  };
}

export function lineStatePath(): string {
  return getGlobalOmcStatePath("notify", "line-entries.json");
}

/** The signature LINE sends in X-Line-Signature for a body. */
export function lineSignature(body: Buffer, channelSecret: string): string {
  return createHmac("sha256", channelSecret).update(body).digest("base64");
}

export function verifyLineSignature(body: Buffer, signature: string | undefined, channelSecret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(lineSignature(body, channelSecret), "base64");
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface LineTextMessage {
  type: "text";
  text: string;
}

/** Split an answer into text messages of at most 5000 characters, at most five; a longer answer ends in "…". */
export function splitForLine(text: string): LineTextMessage[] {
  const characters = Array.from(text);
  const bubbles: LineTextMessage[] = [];
  for (let i = 0; i < characters.length && bubbles.length < LINE_MAX_BUBBLES; i += LINE_MAX_BUBBLE_CHARS) {
    bubbles.push({ type: "text", text: characters.slice(i, i + LINE_MAX_BUBBLE_CHARS).join("") });
  }
  if (characters.length > LINE_MAX_BUBBLES * LINE_MAX_BUBBLE_CHARS) {
    const last = bubbles[bubbles.length - 1];
    bubbles[bubbles.length - 1] = {
      type: "text",
      text: `${Array.from(last.text).slice(0, LINE_MAX_BUBBLE_CHARS - 1).join("")}…`,
    };
  }
  return bubbles;
}

type EntryState = "PENDING" | "READY" | "DELIVERING" | "DELIVERED" | "ERROR";

interface LineEntry {
  /** Chat the message came from: the answer goes back there. */
  to: string;
  /** Session the message was routed to, when the registry knows it: its session-idle answers this entry. */
  sessionId?: string;
  /** Pane the message was routed to: a session-idle of that pane answers the entry when the entry names no session. */
  tmuxPaneId?: string;
  /** When the message arrived; an entry older than the retention window is no answer target. */
  createdAt: number;
  /** Last change: the retention window counts from here. */
  updatedAt: number;
  state: EntryState;
  buttonShown: boolean;
  answer?: string;
}

type LineEntries = Record<string, LineEntry>;

function readEntries(file: string): LineEntries {
  if (!existsSync(file)) return {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const entries = typeof parsed === "object" && parsed !== null ? (parsed as { entries?: unknown }).entries : undefined;
    return typeof entries === "object" && entries !== null ? (entries as LineEntries) : {};
  } catch {
    return {};
  }
}

function ownEntry(entries: LineEntries, id: string): LineEntry | undefined {
  return Object.prototype.hasOwnProperty.call(entries, id) ? entries[id] : undefined;
}

function saveEntries(file: string, entries: LineEntries, now: number): void {
  for (const [id, entry] of Object.entries(entries)) {
    // A READY answer is never dropped: the delivery check pushes it once its button window has closed.
    if (entry.state !== "READY" && now - entry.updatedAt > ENTRY_RETENTION_MS) delete entries[id];
  }
  writeSecureJson(file, { entries });
}

/**
 * Runs one change of the state file under its lock: the hook (sendLine) and the listener are different processes that
 * read and rewrite the same file, as the Buzz adapter does.
 */
function withStateLock<T>(file: string, change: () => T): T {
  // The lock creates the directory with the default mode, so it is made owner-only first.
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return withFileLockSync(lockPathFor(file), change, { timeoutMs: STATE_LOCK_TIMEOUT_MS });
}

/** Adds a waiting message with the route it was accepted into; false when the message id is already an entry (a redelivered event). */
function addEntry(file: string, id: string, to: string, route: AcceptedRoute, now: number): boolean {
  return withStateLock(file, () => {
    const entries = readEntries(file);
    if (ownEntry(entries, id)) return false;
    entries[id] = { to, sessionId: route.sessionId, tmuxPaneId: route.paneId, createdAt: now, updatedAt: now, state: "PENDING", buttonShown: false };
    saveEntries(file, entries, now);
    return true;
  });
}

function updateEntry(file: string, id: string, now: number, change: (entry: LineEntry) => void): void {
  withStateLock(file, () => {
    const entries = readEntries(file);
    const entry = ownEntry(entries, id);
    if (!entry) return;
    change(entry);
    entry.updatedAt = now;
    saveEntries(file, entries, now);
  });
}

/** Claims the answer of a READY entry for delivery (DELIVERING); undefined when the entry is not READY any more. */
function claimAnswer(file: string, id: string, now: number): LineEntry | undefined {
  return withStateLock(file, () => {
    const entries = readEntries(file);
    const entry = ownEntry(entries, id);
    if (!entry || entry.state !== "READY") return undefined;
    entry.state = "DELIVERING";
    entry.updatedAt = now;
    saveEntries(file, entries, now);
    return entry;
  });
}

/**
 * The oldest message still waiting for its answer that belongs to `sessionId`, or to `paneId` when its entry names no session; a message older than the retention window is no answer
 * target.
 */
function oldestPending(entries: LineEntries, now: number, sessionId: string, paneId: string | undefined): [string, LineEntry] | undefined {
  return Object.entries(entries)
    .filter(
      ([, entry]) =>
        entry.state === "PENDING" &&
        (entry.sessionId !== undefined ? entry.sessionId === sessionId : entry.tmuxPaneId !== undefined && entry.tmuxPaneId === paneId) &&
        now - entry.createdAt <= ENTRY_RETENTION_MS,
    )
    .sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
}

interface LineContext {
  accessToken: string;
  fetchImpl: typeof fetch;
  stateFile: string;
  now: () => number;
  log: (message: string) => void;
}

/** One Messaging API call; returns the error text, or undefined on success. The token never appears in it. */
async function callLine(ctx: LineContext, path: "reply" | "push", body: Record<string, unknown>): Promise<string | undefined> {
  try {
    const response = await ctx.fetchImpl(`${LINE_API}/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.ok ? undefined : `LINE ${path} failed: HTTP ${response.status}`;
  } catch (error) {
    return `LINE ${path} failed: ${String(error)}`;
  }
}

/** Deliver an answer claimed for delivery: with the reply token when one is held, then with the Push API to the chat. */
async function deliverAnswer(
  ctx: LineContext,
  id: string,
  entry: LineEntry,
  replyToken: string | undefined,
): Promise<string | undefined> {
  const messages = splitForLine(entry.answer ?? "");
  let error: string | undefined = replyToken === undefined ? "no reply token" : await callLine(ctx, "reply", { replyToken, messages });
  if (error !== undefined) {
    ctx.log(`WARN: ${error}; pushing the answer`);
    error = await callLine(ctx, "push", { to: entry.to, messages });
  }
  updateEntry(ctx.stateFile, id, ctx.now(), (current) => {
    current.state = error === undefined ? "DELIVERED" : "ERROR";
  });
  if (error !== undefined) ctx.log(`ERROR: LINE answer not delivered: ${error}`);
  return error;
}

async function showButton(ctx: LineContext, id: string, replyToken: string): Promise<void> {
  const error = await callLine(ctx, "reply", {
    replyToken,
    messages: [
      {
        type: "template",
        altText: BUTTON_TEXT,
        template: {
          type: "buttons",
          text: BUTTON_TEXT,
          actions: [{ type: "postback", label: BUTTON_LABEL, data: `${POSTBACK_PREFIX}${id}` }],
        },
      },
    ],
  });
  if (error !== undefined) {
    ctx.log(`WARN: ${error}`);
    return;
  }
  updateEntry(ctx.stateFile, id, ctx.now(), (entry) => {
    entry.buttonShown = true;
  });
}

async function replyText(ctx: LineContext, replyToken: string, text: string): Promise<void> {
  const error = await callLine(ctx, "reply", { replyToken, messages: [{ type: "text", text }] });
  if (error !== undefined) ctx.log(`WARN: ${error}`);
}

/**
 * Send a notification. A session-idle answer goes to the oldest waiting message of its own session, or of its own pane when that entry names no session. Everything else,
 * and a session with no waiting message, goes to the home channel. An answer whose reply token has expired and whose
 * button was never shown is pushed at once.
 */
export async function sendLine(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  stateFile: string = lineStatePath(),
  now: () => number = Date.now,
): Promise<NotificationResult> {
  const settings = lineSettings(env);
  if (!settings.accessToken) {
    return { platform: "line", success: false, error: "OMC_LINE_CHANNEL_ACCESS_TOKEN is not set" };
  }
  if (payload.message.trim() === "") return { platform: "line", success: false, error: "empty message" };
  const ctx: LineContext = { accessToken: settings.accessToken, fetchImpl, stateFile, now, log: () => {} };

  const at = now();
  const waiting = payload.event === "session-idle" ? oldestPending(readEntries(stateFile), at, payload.sessionId, payload.tmuxPaneId) : undefined;
  if (waiting) {
    const [id, entry] = waiting;
    updateEntry(stateFile, id, at, (current) => {
      current.state = "READY";
      current.answer = payload.message;
    });
    if (entry.buttonShown || at - entry.createdAt <= REPLY_TOKEN_MAX_AGE_MS) return { platform: "line", success: true };
    const claimed = claimAnswer(stateFile, id, at);
    // Another delivery claimed the answer first: it is being sent by the listener.
    if (claimed === undefined) return { platform: "line", success: true };
    const error = await deliverAnswer(ctx, id, claimed, undefined);
    return error === undefined ? { platform: "line", success: true } : { platform: "line", success: false, error };
  }

  if (settings.homeChannel === undefined) {
    return { platform: "line", success: false, error: "OMC_LINE_HOME_CHANNEL is not set" };
  }
  const error = await callLine(ctx, "push", { to: settings.homeChannel, messages: splitForLine(payload.message) });
  return error === undefined ? { platform: "line", success: true } : { platform: "line", success: false, error };
}

interface LineSource {
  type?: string;
  userId?: string;
  groupId?: string;
  roomId?: string;
}

interface LineEvent {
  type?: string;
  replyToken?: string;
  source?: LineSource;
  message?: { id?: string; type?: string; text?: string };
  postback?: { data?: string };
}

/** The chat an event belongs to: the user for a one-to-one chat, else the group or room. */
function chatOf(source: LineSource | undefined): string | undefined {
  if (!source) return undefined;
  if (source.type === "user") return source.userId;
  if (source.type === "group") return source.groupId;
  if (source.type === "room") return source.roomId;
  return undefined;
}

interface HeldToken {
  token: string;
  receivedAt: number;
}

interface ListenerContext extends LineContext {
  onMessage: InboundHandler;
  senderAllowed: (senderId: string) => boolean;
  allowedGroups: readonly string[];
  slowResponseMs: number;
  /** Reply tokens of waiting messages, held in memory only. */
  tokens: Map<string, HeldToken>;
}

/** The session and pane the daemon routed an accepted message to; undefined when it did not accept the message. */
interface AcceptedRoute {
  sessionId?: string;
  paneId?: string;
}

function acceptedRoute(result: unknown): AcceptedRoute | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const { accepted, sessionId, paneId } = result as { accepted?: unknown; sessionId?: unknown; paneId?: unknown };
  if (accepted !== true) return undefined;
  return {
    sessionId: typeof sessionId === "string" ? sessionId : undefined,
    paneId: typeof paneId === "string" ? paneId : undefined,
  };
}

/** Hands a text message to the daemon. A waiting entry is made only when the daemon accepted it into a route. */
async function handleMessage(ctx: ListenerContext, event: LineEvent): Promise<void> {
  const message = event.message;
  if (message?.type !== "text" || typeof message.id !== "string" || typeof message.text !== "string") return;
  const chat = chatOf(event.source);
  const senderId = event.source?.userId;
  if (chat === undefined || senderId === undefined) return;
  if (event.source?.type !== "user" && !ctx.allowedGroups.includes(chat)) {
    ctx.log(`REJECTED LINE source ${chat}: not in OMC_LINE_ALLOWED_GROUPS`);
    return;
  }
  const now = ctx.now();
  const route = acceptedRoute(
    await ctx.onMessage({ platform: "line", chat, senderId, sender: senderId, messageId: message.id, text: message.text }),
  );
  if (route === undefined || (route.sessionId === undefined && route.paneId === undefined)) return;
  if (event.replyToken === undefined || !ctx.senderAllowed(senderId)) return;
  if (addEntry(ctx.stateFile, message.id, chat, route, now)) {
    ctx.tokens.set(message.id, { token: event.replyToken, receivedAt: now });
  }
}

async function handlePostback(ctx: ListenerContext, event: LineEvent): Promise<void> {
  const data = event.postback?.data;
  if (typeof data !== "string" || !data.startsWith(POSTBACK_PREFIX) || event.replyToken === undefined) return;
  const id = data.slice(POSTBACK_PREFIX.length);
  const replyToken = event.replyToken;
  const chat = chatOf(event.source);
  const senderId = event.source?.userId;
  const entry = ownEntry(readEntries(ctx.stateFile), id);
  if (!entry || chat === undefined || entry.to !== chat || senderId === undefined || !ctx.senderAllowed(senderId)) {
    await replyText(ctx, replyToken, EXPIRED_TEXT);
    return;
  }
  const claimed = claimAnswer(ctx.stateFile, id, ctx.now());
  if (claimed) {
    await deliverAnswer(ctx, id, claimed, replyToken);
    return;
  }
  switch (entry.state) {
    case "PENDING":
      await replyText(ctx, replyToken, STILL_THINKING_TEXT);
      return;
    case "READY":
    case "DELIVERING":
    case "DELIVERED":
      await replyText(ctx, replyToken, ALREADY_REPLIED_TEXT);
      return;
    case "ERROR":
      await replyText(ctx, replyToken, EXPIRED_TEXT);
      return;
  }
}

/** One pass over the waiting messages: deliver answers that are ready, offer the button to slow ones. */
async function tick(ctx: ListenerContext): Promise<void> {
  const now = ctx.now();
  for (const [id, held] of ctx.tokens) {
    if (now - held.receivedAt > REPLY_TOKEN_MAX_AGE_MS) ctx.tokens.delete(id);
  }
  const entries = readEntries(ctx.stateFile);
  for (const [id, entry] of Object.entries(entries)) {
    const held = ctx.tokens.get(id);
    if (entry.state === "READY") {
      // A shown button waits for its tap; once the retention window closes, the answer is pushed instead.
      if (entry.buttonShown && now - entry.updatedAt <= ENTRY_RETENTION_MS) continue;
      const claimed = claimAnswer(ctx.stateFile, id, now);
      if (claimed === undefined) continue;
      ctx.tokens.delete(id);
      await deliverAnswer(ctx, id, claimed, held?.token);
    } else if (
      entry.state === "PENDING" &&
      !entry.buttonShown &&
      held !== undefined &&
      ctx.slowResponseMs > 0 &&
      now - entry.createdAt >= ctx.slowResponseMs
    ) {
      ctx.tokens.delete(id);
      await showButton(ctx, id, held.token);
    }
  }
}

function receiveWebhook(
  ctx: ListenerContext,
  channelSecret: string,
  body: Buffer,
  signature: string | undefined,
): { status: number; done: Promise<void> } {
  if (!verifyLineSignature(body, signature, channelSecret)) return { status: 401, done: Promise.resolve() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf-8"));
  } catch {
    return { status: 400, done: Promise.resolve() };
  }
  const events = typeof parsed === "object" && parsed !== null && Array.isArray((parsed as { events?: unknown }).events)
    ? ((parsed as { events: unknown[] }).events)
    : [];
  const done = (async () => {
    for (const value of events) {
      if (typeof value !== "object" || value === null) continue;
      const event = value as LineEvent;
      try {
        if (event.type === "message") await handleMessage(ctx, event);
        else if (event.type === "postback") await handlePostback(ctx, event);
      } catch (error) {
        ctx.log(`ERROR: LINE event failed: ${String(error)}`);
      }
    }
  })();
  return { status: 200, done };
}

function readBody(request: IncomingMessage, limit: number): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(tooLarge ? undefined : Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

export interface LineInboundOptions {
  settings: LineSettings & { accessToken: string; channelSecret: string };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  fetchImpl?: typeof fetch;
  stateFile?: string;
  port?: number;
  host?: string;
  now?: () => number;
  /** Interval of the answer delivery check, in milliseconds; tests shorten it. */
  tickMs?: number;
  onListening?: (port: number) => void;
}

/**
 * Serve the webhook until the signal aborts. A request with a bad signature gets 401 and nothing is read from it.
 * A verified request is answered 200 at once; its events are handled after the answer.
 */
export async function runLineInbound(options: LineInboundOptions): Promise<void> {
  const { settings, signal, log } = options;
  const ctx: ListenerContext = {
    accessToken: settings.accessToken,
    fetchImpl: options.fetchImpl ?? fetch,
    stateFile: options.stateFile ?? lineStatePath(),
    now: options.now ?? Date.now,
    log,
    onMessage: options.onMessage,
    senderAllowed: options.senderAllowed,
    allowedGroups: settings.allowedGroups,
    slowResponseMs: settings.slowResponseMs,
    tokens: new Map<string, HeldToken>(),
  };

  const server = createServer((request, response) => {
    serveWebhook(request, response, ctx, settings.channelSecret).catch((error) => {
      log(`ERROR: LINE webhook request failed: ${String(error)}`);
      response.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? LINE_WEBHOOK_PORT, options.host ?? "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  log(`LINE webhook listening on ${address.address}:${address.port}${WEBHOOK_PATH}`);
  options.onListening?.(address.port);

  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    tick(ctx)
      .catch((error) => log(`ERROR: LINE delivery check failed: ${String(error)}`))
      .finally(() => {
        ticking = false;
      });
  }, options.tickMs ?? TICK_MS);

  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  clearInterval(timer);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function serveWebhook(request: IncomingMessage, response: ServerResponse, ctx: ListenerContext, channelSecret: string): Promise<void> {
  if (request.method !== "POST" || new URL(request.url ?? "/", "http://localhost").pathname !== WEBHOOK_PATH) {
    response.writeHead(404).end();
    return;
  }
  const body = await readBody(request, MAX_BODY_BYTES);
  if (body === undefined) {
    response.writeHead(413).end();
    return;
  }
  const header = request.headers["x-line-signature"];
  const result = receiveWebhook(ctx, channelSecret, body, typeof header === "string" ? header : undefined);
  response.writeHead(result.status).end();
  await result.done;
}

export const lineAdapter: PlatformAdapter = {
  id: "line",
  send: (payload) => sendLine(payload),
  async startInbound(onMessage, signal, log) {
    const settings = lineSettings();
    const { accessToken, channelSecret } = settings;
    if (accessToken === undefined || channelSecret === undefined) {
      log("ERROR: LINE listener not started: OMC_LINE_CHANNEL_ACCESS_TOKEN and OMC_LINE_CHANNEL_SECRET are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runLineInbound({
      settings: { ...settings, accessToken, channelSecret },
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("line", senderId),
    });
  },
};
