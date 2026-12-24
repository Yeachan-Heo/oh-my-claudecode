/**
 * Mattermost adapter: posts notifications to one channel through the REST v4 API and reads posts from the WebSocket
 * event stream. The wire protocol (GET /api/v4/users/me, POST /api/v4/posts, /api/v4/websocket opened with an
 * authentication_challenge, "posted" events carrying a JSON encoded post) follows the Hermes Agent Mattermost adapter
 * (MIT, plugins/platforms/mattermost/adapter.py).
 * Settings come from the environment: OMC_MATTERMOST_URL, OMC_MATTERMOST_TOKEN, OMC_MATTERMOST_CHANNEL (the channel
 * that notifications go to), OMC_MATTERMOST_CHANNEL_PROMPTS (a JSON object of channel id to prompt).
 * A direct message is always accepted; a channel post is accepted when it mentions the bot or answers a notification
 * this adapter sent.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import { lookupByMessageId } from "../session-registry.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** Reconnect pause after the first lost connection, in milliseconds; it doubles up to the maximum. */
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;
/** A rejected token ends the connection loop: retrying cannot succeed. */
const STOP_STATUSES = new Set([401]);
/** Mattermost refuses a post above its MaxPostSize (16383 characters by default); longer text is posted in parts. */
export const MATTERMOST_MAX_POST_CHARS = 16000;
/** A connection with no frame for this long is closed and reopened: a half-open socket never reports its end. */
const MATTERMOST_IDLE_MS = 90_000;
/** The identity lookup gives up after this long, so a stalled request cannot hold the loop. */
const USERS_ME_TIMEOUT_MS = 15_000;
/** A post request is aborted after this long: the dispatcher stops waiting after 15 s but does not cancel the request. */
const SEND_TIMEOUT_MS = 10_000;
/** Interval of the client ping. The server answers each ping, and the answer keeps a quiet channel's connection alive. */
const MATTERMOST_PING_MS = 30_000;

export interface MattermostSettings {
  serverUrl: string;
  token: string;
  channelId?: string;
  /** Extra instructions per channel id, prefixed to the text of each accepted message in that channel. */
  channelPrompts: Map<string, string>;
}

interface MattermostUser {
  id: string;
  username: string;
}

interface SessionOutcome {
  /** True when the loop must end: the token was rejected or the signal aborted. */
  stop: boolean;
  /** True when the WebSocket authenticated during this session; the reconnect pause starts again. */
  connected: boolean;
}

/** The parts of a WebSocket the adapter uses; a test injects a stand-in with this surface. */
export interface MattermostSocket {
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type MattermostSocketConstructor = new (url: string) => MattermostSocket;

export interface MattermostInboundOptions {
  settings: MattermostSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  /** WebSocket constructor for the event stream; defaults to the global one. Injected by tests. */
  webSocketImpl?: MattermostSocketConstructor;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Silence after which a connection is closed; injected by tests. */
  idleMs?: number;
  /** Interval of the client ping; injected by tests. */
  pingMs?: number;
  /** True when a message id is a notification this adapter sent; the adapter's start passes the session registry lookup. */
  isNotificationReply: (messageId: string) => boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseChannelPrompts(raw: string | undefined): Map<string, string> {
  if (raw === undefined || raw.trim() === "") return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("OMC_MATTERMOST_CHANNEL_PROMPTS is not valid JSON");
  }
  if (!isRecord(parsed) || !Object.values(parsed).every((value) => typeof value === "string")) {
    throw new Error("OMC_MATTERMOST_CHANNEL_PROMPTS must be a JSON object of channel id to prompt");
  }
  return new Map(Object.entries(parsed) as [string, string][]);
}

export function mattermostSettings(env: NodeJS.ProcessEnv = process.env): MattermostSettings | null {
  const serverUrl = env.OMC_MATTERMOST_URL?.trim().replace(/\/+$/, "");
  const token = env.OMC_MATTERMOST_TOKEN?.trim();
  if (!serverUrl || !token) return null;
  return {
    serverUrl,
    token,
    channelId: env.OMC_MATTERMOST_CHANNEL?.trim() || undefined,
    channelPrompts: parseChannelPrompts(env.OMC_MATTERMOST_CHANNEL_PROMPTS),
  };
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/** Publish the payload as one post to the notification channel. */
/** Split text into parts of at most MATTERMOST_MAX_POST_CHARS characters, never inside a code point. */
function splitForMattermost(text: string): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += MATTERMOST_MAX_POST_CHARS) {
    parts.push(characters.slice(i, i + MATTERMOST_MAX_POST_CHARS).join(""));
  }
  return parts.length > 0 ? parts : [""];
}

/** The id of the post the server created, or undefined when the response carries none. */
async function createdPostId(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    return isRecord(body) && typeof body.id === "string" ? body.id : undefined;
  } catch {
    return undefined;
  }
}

export async function sendMattermost(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  let settings: MattermostSettings | null;
  try {
    settings = mattermostSettings(env);
  } catch (error) {
    return { platform: "mattermost", success: false, error: errorMessage(error) };
  }
  if (!settings) {
    return { platform: "mattermost", success: false, error: "OMC_MATTERMOST_URL and OMC_MATTERMOST_TOKEN are not set" };
  }
  if (!settings.channelId) {
    return { platform: "mattermost", success: false, error: "OMC_MATTERMOST_CHANNEL is not set" };
  }
  try {
    let messageId: string | undefined;
    for (const [index, message] of splitForMattermost(payload.message).entries()) {
      const response = await fetchImpl(`${settings.serverUrl}/api/v4/posts`, {
        method: "POST",
        headers: { ...authHeaders(settings.token), "Content-Type": "application/json" },
        body: JSON.stringify({ channel_id: settings.channelId, message }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { platform: "mattermost", success: false, error: `mattermost post failed: HTTP ${response.status}` };
      }
      // The first part is the post a reply targets, so its id is the id of the notification.
      if (index === 0) messageId = await createdPostId(response);
    }
    return { platform: "mattermost", success: true, ...(messageId === undefined ? {} : { messageId }) };
  } catch (error) {
    return { platform: "mattermost", success: false, error: `mattermost post failed: ${errorMessage(error)}` };
  }
}

/** Pause before the next connection: 2 s after the first loss, doubling, at most 60 s. */
export function mattermostReconnectDelayMs(attempt: number): number {
  return Math.min(RECONNECT_BASE_MS * 2 ** attempt, RECONNECT_MAX_MS);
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

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The text without the bot's @username, or null when the text does not mention the bot. The username must not be
 * part of a longer name (@hermes-dev, @hermes.dev); a period after it ends the mention.
 */
function stripMention(text: string, username: string): string | null {
  const pattern = `(?<![A-Za-z0-9_.-])@${escapeRegExp(username)}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`;
  if (!new RegExp(pattern, "i").test(text)) return null;
  return text.replace(new RegExp(pattern, "gi"), "").trim();
}

function websocketUrl(serverUrl: string): string {
  return `${serverUrl.replace(/^http/, "ws")}/api/v4/websocket`;
}

/** Turn one "posted" event into an inbound message, or drop it. */
function handlePosted(
  data: unknown,
  me: MattermostUser,
  settings: MattermostSettings,
  onMessage: InboundHandler,
  isNotificationReply: (messageId: string) => boolean,
): void {
  if (!isRecord(data) || typeof data.post !== "string") return;
  let post: unknown;
  try {
    post = JSON.parse(data.post);
  } catch {
    return;
  }
  if (
    !isRecord(post) ||
    typeof post.id !== "string" ||
    typeof post.channel_id !== "string" ||
    typeof post.user_id !== "string" ||
    typeof post.message !== "string"
  ) {
    return;
  }
  // The bot's own posts and system posts (joins, header changes) are never input.
  if (post.user_id === me.id || (typeof post.type === "string" && post.type !== "")) return;

  // A reply in a thread names the post it answers. Only a reply to a notification this adapter sent is accepted without
  // a mention; the listener then finds the notification by replyTo.
  const root = typeof post.root_id === "string" && post.root_id !== "" ? post.root_id : undefined;
  const answersNotification = root !== undefined && isNotificationReply(root);
  const direct = data.channel_type === "D";
  let text = post.message;
  let mentioned = direct;
  if (!direct) {
    const stripped = stripMention(text, me.username);
    if (stripped !== null) {
      text = stripped;
      mentioned = true;
    }
  }
  if (!mentioned && !answersNotification) return;
  if (text.trim() === "") return;

  // A command and an answer to a notification keep their exact text: the listener matches both before any prefix.
  const instructions = settings.channelPrompts.get(post.channel_id)?.replace(/\s+/g, " ").trim();
  if (instructions && !answersNotification && !text.startsWith("/")) {
    text = `[Channel instructions: ${instructions}] ${text}`;
  }

  const sender = typeof data.sender_name === "string" ? data.sender_name.replace(/^@/, "") : "";
  onMessage({
    platform: "mattermost",
    chat: post.channel_id,
    thread: root,
    replyTo: root,
    senderId: post.user_id,
    sender: sender || post.user_id,
    messageId: post.id,
    text,
    // The route counts a message as addressed to the bot only when it names the bot.
    replyToBot: mentioned,
  });
}

/** One connection: resolve the bot identity, open the WebSocket, authenticate and read events until it closes. */
async function runSession(
  options: MattermostInboundOptions,
  socketImpl: MattermostSocketConstructor,
): Promise<SessionOutcome> {
  const { settings, onMessage, signal, log } = options;
  const fetchImpl = options.fetchImpl ?? fetch;

  let me: MattermostUser;
  try {
    const response = await fetchImpl(`${settings.serverUrl}/api/v4/users/me`, {
      headers: authHeaders(settings.token),
      signal: AbortSignal.timeout(USERS_ME_TIMEOUT_MS),
    });
    if (STOP_STATUSES.has(response.status)) {
      log(`ERROR: Mattermost authentication failed: HTTP ${response.status}`);
      return { stop: true, connected: false };
    }
    if (!response.ok) {
      log(`WARN: Mattermost users/me returned HTTP ${response.status}`);
      return { stop: false, connected: false };
    }
    const body: unknown = await response.json();
    if (!isRecord(body) || typeof body.id !== "string" || typeof body.username !== "string") {
      log("WARN: Mattermost users/me returned no id and username");
      return { stop: false, connected: false };
    }
    me = { id: body.id, username: body.username };
  } catch (error) {
    if (signal.aborted) return { stop: true, connected: false };
    log(`WARN: Mattermost users/me failed: ${errorMessage(error)}`);
    return { stop: false, connected: false };
  }

  return new Promise<SessionOutcome>((resolve) => {
    if (signal.aborted) {
      resolve({ stop: true, connected: false });
      return;
    }
    const ws = new socketImpl(websocketUrl(settings.serverUrl));
    let connected = false;
    let settled = false;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    let seq = 1;
    const armIdle = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        log("WARN: Mattermost WebSocket silent too long; reconnecting");
        ws.close();
        // A half-open socket may never report its close, so the session ends here rather than waiting for that event.
        finish({ stop: false, connected });
      }, options.idleMs ?? MATTERMOST_IDLE_MS);
    };
    const finish = (outcome: SessionOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      clearInterval(ping);
      signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    const onAbort = (): void => {
      ws.close();
      finish({ stop: true, connected });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    armIdle();
    ws.addEventListener("open", () => {
      armIdle();
      ws.send(JSON.stringify({ seq, action: "authentication_challenge", data: { token: settings.token } }));
      ping = setInterval(() => {
        seq += 1;
        ws.send(JSON.stringify({ seq, action: "ping" }));
      }, options.pingMs ?? MATTERMOST_PING_MS);
    });
    ws.addEventListener("message", (event) => {
      armIdle();
      let frame: unknown;
      try {
        frame = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(frame)) return;
      if (frame.seq_reply === 1) {
        if (frame.status === "OK") {
          connected = true;
          log("Mattermost WebSocket authenticated");
        } else {
          log("ERROR: Mattermost WebSocket authentication failed");
          ws.close();
          finish({ stop: true, connected: false });
        }
        return;
      }
      if (frame.event === "posted") handlePosted(frame.data, me, settings, onMessage, options.isNotificationReply);
    });
    ws.addEventListener("error", () => {
      log("WARN: Mattermost WebSocket error");
    });
    ws.addEventListener("close", () => finish({ stop: false, connected }));
  });
}

/**
 * Keep the WebSocket open until the signal aborts. A lost connection is reopened after the reconnect pause; the
 * pause starts again at 2 s once a connection has authenticated. A rejected token ends the loop with one log line.
 */
export async function runMattermostInbound(options: MattermostInboundOptions): Promise<void> {
  const { signal, log } = options;
  // The global WebSocket needs Node 20.10+ (--experimental-websocket on Node 20). Without it the adapter still sends.
  const socketImpl =
    options.webSocketImpl ?? (globalThis.WebSocket as unknown as MattermostSocketConstructor | undefined);
  if (!socketImpl) {
    log("WARN: WebSocket not available, Mattermost input requires Node 20.10+");
    return;
  }
  const sleep = options.sleep ?? delay;
  let attempt = 0;
  while (!signal.aborted) {
    const outcome = await runSession(options, socketImpl);
    if (outcome.stop || signal.aborted) return;
    if (outcome.connected) attempt = 0;
    const pause = mattermostReconnectDelayMs(attempt++);
    log(`WARN: Mattermost connection lost, reconnecting in ${pause / 1000}s`);
    await sleep(pause, signal);
  }
}

export const mattermostAdapter: PlatformAdapter = {
  id: "mattermost",
  send: (payload) => sendMattermost(payload),
  async startInbound(onMessage, signal, log) {
    let settings: MattermostSettings | null;
    try {
      settings = mattermostSettings();
    } catch (error) {
      log(`ERROR: ${errorMessage(error)}`);
      return;
    }
    if (!settings) {
      log("WARN: Mattermost input needs OMC_MATTERMOST_URL and OMC_MATTERMOST_TOKEN");
      return;
    }
    await runMattermostInbound({
      settings,
      onMessage,
      signal,
      log,
      isNotificationReply: (messageId) => Boolean(lookupByMessageId("mattermost", messageId)),
    });
  },
};
