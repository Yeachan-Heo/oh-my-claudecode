/**
 * ntfy adapter: publishes notifications to a topic and reads the topic's JSON stream for inbound messages.
 * Settings come from the environment: OMC_NTFY_TOPIC, OMC_NTFY_SERVER_URL (default https://ntfy.sh),
 * OMC_NTFY_TOKEN (Bearer token, or user:password for Basic), OMC_NTFY_PUBLISH_TOPIC, OMC_NTFY_MARKDOWN=1.
 * The topic is the sender identity; the Title header is not used for authorization. Inbound needs OMC_NTFY_TOKEN:
 * without a token the subscription is not opened, because on a public topic the name is the only secret. Allow-listing
 * a topic trusts every publisher on it. Each publication carries the tag "omc"; inbound messages with that tag are
 * this adapter's own output and are not delivered. The token authenticates this client to the server, not the sender:
 * the topic must be reserved, or its write access restricted, on the server.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** ntfy caps one message at 4096 bytes; longer text is published as several messages. */
export const NTFY_MAX_MESSAGE_BYTES = 4096;
/** Tag on every publication; inbound messages carrying it were published by this adapter and are dropped. */
const OWN_TAG = "omc";
const DEFAULT_SERVER_URL = "https://ntfy.sh";
/** Longest silence on the subscription before it is reopened. ntfy sends keepalive lines, so silence means a dead stream. */
const NTFY_IDLE_LIMIT_MS = 120_000;
/** Reconnect pauses after a failed subscribe, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** Statuses after which the subscription is not retried: the token or the topic is wrong. */
const STOP_STATUSES = new Set([401, 404]);
/** A publish request is aborted after this long: the dispatcher stops waiting after 15 s but does not cancel the request. */
const SEND_TIMEOUT_MS = 10_000;

export interface NtfySettings {
  serverUrl: string;
  topic: string;
  publishTopic: string;
  token?: string;
  markdown: boolean;
}

export function ntfySettings(env: NodeJS.ProcessEnv = process.env): NtfySettings | null {
  const topic = env.OMC_NTFY_TOPIC?.trim();
  if (!topic) return null;
  return {
    serverUrl: (env.OMC_NTFY_SERVER_URL?.trim() || DEFAULT_SERVER_URL).replace(/\/+$/, ""),
    topic,
    publishTopic: env.OMC_NTFY_PUBLISH_TOPIC?.trim() || topic,
    token: env.OMC_NTFY_TOKEN?.trim() || undefined,
    markdown: env.OMC_NTFY_MARKDOWN === "1",
  };
}

/** Logged when inbound starts: the topic is the sender identity, and a token does not make it private. */
const NTFY_INBOUND_TOPIC_WARNING =
  "WARN: ntfy inbound: the topic name is the sender identity, and OMC_NTFY_TOKEN only authenticates this client to the server. Reserve the topic or restrict its write access on the server.";
/** Logged instead of subscribing when there is no token: an anonymous subscription lets anyone who knows the topic name publish into it. */
const NTFY_INBOUND_TOKEN_REQUIRED =
  "WARN: ntfy inbound not started: OMC_NTFY_TOKEN is not set. Without a token the subscription is anonymous, so anyone who knows the topic name can publish into it. Set OMC_NTFY_TOKEN and reserve the topic on the server.";

/** Basic for "user:password", Bearer for an access token. */
export function ntfyAuthorization(token: string | undefined): string | undefined {
  if (!token) return undefined;
  if (token.includes(":")) return `Basic ${Buffer.from(token, "utf-8").toString("base64")}`;
  return `Bearer ${token}`;
}

/** Split text into publications of at most NTFY_MAX_MESSAGE_BYTES UTF-8 bytes, never inside a character. */
export function splitForNtfy(text: string): string[] {
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > NTFY_MAX_MESSAGE_BYTES && current !== "") {
      parts.push(current);
      current = "";
      bytes = 0;
    }
    current += character;
    bytes += size;
  }
  parts.push(current);
  return parts;
}

function requestHeaders(settings: NtfySettings): Record<string, string> {
  const headers: Record<string, string> = {};
  const authorization = ntfyAuthorization(settings.token);
  if (authorization) headers.Authorization = authorization;
  return headers;
}

/** Publish the payload as one or more messages; stops at the first failed publication. */
export async function sendNtfy(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const settings = ntfySettings(env);
  if (!settings) {
    return { platform: "ntfy", success: false, error: "OMC_NTFY_TOPIC is not set" };
  }
  return publishNtfy(settings, payload.event, payload.message, fetchImpl);
}

/**
 * Reply in the topic a command came from. The adapter publishes only to its publish topic, so a command from any other
 * topic gets no reply: the result says why, and nothing is published.
 */
export async function replyNtfyInChat(
  message: InboundMessage,
  text: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const settings = ntfySettings(env);
  if (!settings) return { platform: "ntfy", success: false, error: "OMC_NTFY_TOPIC is not set" };
  if (message.chat !== settings.publishTopic) {
    return { platform: "ntfy", success: false, error: "the command came from a topic other than the publish topic" };
  }
  return publishNtfy(settings, "chat-command", text, fetchImpl);
}

/** Publish text to the publish topic as one or more messages; stops at the first failed publication. */
async function publishNtfy(
  settings: NtfySettings,
  title: string,
  text: string,
  fetchImpl: typeof fetch,
): Promise<NotificationResult> {
  const url = `${settings.serverUrl}/${encodeURIComponent(settings.publishTopic)}`;
  for (const part of splitForNtfy(text)) {
    const headers: Record<string, string> = {
      ...requestHeaders(settings),
      Title: title,
      Priority: "3",
      Tags: OWN_TAG,
    };
    if (settings.markdown) headers["X-Markdown"] = "yes";
    try {
      const response = await fetchImpl(url, { method: "POST", headers, body: part, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (!response.ok) {
        return { platform: "ntfy", success: false, error: `ntfy publish failed: HTTP ${response.status}` };
      }
    } catch (error) {
      return { platform: "ntfy", success: false, error: `ntfy publish failed: ${String(error)}` };
    }
  }
  return { platform: "ntfy", success: true };
}

/** Pause for ms, or until the signal aborts. The abort listener is removed when the pause ends on its own. */
export function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface NtfyInboundOptions {
  settings: NtfySettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Longest silence before the stream is reopened; injected by tests. */
  idleMs?: number;
}

/** The next chunk of the stream. Rejects, and cancels the stream, when no chunk comes within idleMs. */
function readWithIdle(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleMs: number,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`no event for ${idleMs} ms`));
      reader.cancel().catch(() => {});
    }, idleMs);
    reader.read().then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Read newline-delimited JSON from the stream and hand each "message" event to onMessage. Read the JSON lines of a
 * subscription; cursor.since follows the id of each message, so a reconnect resumes after it.
 */
async function readEvents(
  body: ReadableStream<Uint8Array>,
  settings: NtfySettings,
  onMessage: InboundHandler,
  cursor: { since: string },
  idleMs: number,
): Promise<void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await readWithIdle(reader, idleMs);
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
      if (line === "") continue;
      let event: { id?: unknown; event?: unknown; message?: unknown; tags?: unknown };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      // Only a message moves the cursor. open and keepalive carry ids that are not messages; ntfy replays the topic's cache for an unknown id.
      if (event.event === "message" && typeof event.id === "string") cursor.since = event.id;
      if (event.event !== "message" || typeof event.message !== "string" || typeof event.id !== "string") continue;
      if (Array.isArray(event.tags) && event.tags.includes(OWN_TAG)) continue;
      onMessage({
        platform: "ntfy",
        chat: settings.topic,
        senderId: settings.topic,
        sender: settings.topic,
        messageId: event.id,
        text: event.message,
      });
    }
  }
}

/**
 * Keep one subscription to the topic open until the signal aborts. A 401 or 404 ends the loop with one log line;
 * other failures reconnect after RETRY_DELAYS_MS.
 */
export async function runNtfyInbound(options: NtfyInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  if (settings.token === undefined) {
    log("WARN: ntfy inbound not started: OMC_NTFY_TOKEN is not set (inbound needs an access-controlled topic)");
    return;
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const idleMs = options.idleMs ?? NTFY_IDLE_LIMIT_MS;
  const url = `${settings.serverUrl}/${encodeURIComponent(settings.topic)}/json`;
  // Start from now: messages published before the adapter started are not wanted; later reconnects resume after the last id.
  const cursor = { since: String(Math.floor(Date.now() / 1000)) };
  let failures = 0;
  while (!signal.aborted) {
    let response: Response;
    try {
      response = await fetchImpl(`${url}?since=${encodeURIComponent(cursor.since)}`, { headers: requestHeaders(settings), signal });
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: ntfy subscribe failed: ${String(error)}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    if (STOP_STATUSES.has(response.status)) {
      log(`ERROR: ntfy subscription stopped: HTTP ${response.status}`);
      return;
    }
    if (!response.ok || !response.body) {
      log(`WARN: ntfy subscribe returned HTTP ${response.status}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    failures = 0;
    try {
      await readEvents(response.body, settings, onMessage, cursor, idleMs);
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: ntfy stream interrupted: ${String(error)}`);
    }
    // A stream that ends on its own is reopened after the first pause, never in a tight loop.
    await sleep(RETRY_DELAYS_MS[0], signal);
  }
}

export const ntfyAdapter: PlatformAdapter = {
  id: "ntfy",
  // The sender is the topic, and every subscriber reads it: a pairing code would open the whole topic.
  allowsPairing: false,
  send: (payload) => sendNtfy(payload),
  replyInChat: (message, text) => replyNtfyInChat(message, text),
  async startInbound(onMessage, signal, log) {
    const settings = ntfySettings();
    if (!settings) return;
    if (!settings.token) {
      log(NTFY_INBOUND_TOKEN_REQUIRED);
      return;
    }
    log(NTFY_INBOUND_TOPIC_WARNING);
    log("ntfy adapter listener started");
    await runNtfyInbound({ settings, onMessage, signal, log });
  },
};
