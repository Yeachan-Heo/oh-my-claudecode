/**
 * ntfy adapter: publishes notifications to a topic and reads the topic's JSON stream for inbound messages.
 * Settings come from the environment: OMC_NTFY_TOPIC, OMC_NTFY_SERVER_URL (default https://ntfy.sh),
 * OMC_NTFY_TOKEN (Bearer token, or user:password for Basic), OMC_NTFY_PUBLISH_TOPIC, OMC_NTFY_MARKDOWN=1.
 * The topic is the sender identity; the Title header is not used for authorization. Without OMC_NTFY_TOKEN, anyone
 * who knows the topic name can publish inbound messages, and they pass the sender gate when the topic is allowed.
 * With OMC_NTFY_PUBLISH_TOPIC unset, OMC's own publications come back on the subscription as inbound messages.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** ntfy caps one message at 4096 characters; longer text is published as several messages. */
export const NTFY_MAX_MESSAGE_CHARS = 4096;
const DEFAULT_SERVER_URL = "https://ntfy.sh";
/** Reconnect pauses after a failed subscribe, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** Statuses after which the subscription is not retried: the token or the topic is wrong. */
const STOP_STATUSES = new Set([401, 404]);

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

/** Startup warnings for inbound: the topic is the only sender check, and own publications can come back as inbound. */
export function ntfyInboundWarnings(settings: NtfySettings): string[] {
  const warnings: string[] = [];
  if (!settings.token && settings.serverUrl === DEFAULT_SERVER_URL) {
    warnings.push("WARN: ntfy inbound on the public ntfy.sh without OMC_NTFY_TOKEN: the topic name is the only sender check");
  }
  if (settings.publishTopic === settings.topic) {
    warnings.push("WARN: OMC_NTFY_PUBLISH_TOPIC equals OMC_NTFY_TOPIC: OMC's own notifications come back as inbound messages when the topic is allowed");
  }
  return warnings;
}

/** Basic for "user:password", Bearer for an access token. */
export function ntfyAuthorization(token: string | undefined): string | undefined {
  if (!token) return undefined;
  if (token.includes(":")) return `Basic ${Buffer.from(token, "utf-8").toString("base64")}`;
  return `Bearer ${token}`;
}

/** Split text into publications of at most NTFY_MAX_MESSAGE_CHARS characters, never inside a code point. */
export function splitForNtfy(text: string): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += NTFY_MAX_MESSAGE_CHARS) {
    parts.push(characters.slice(i, i + NTFY_MAX_MESSAGE_CHARS).join(""));
  }
  return parts.length > 0 ? parts : [""];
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
  const url = `${settings.serverUrl}/${encodeURIComponent(settings.publishTopic)}`;
  for (const part of splitForNtfy(payload.message)) {
    const headers: Record<string, string> = {
      ...requestHeaders(settings),
      Title: payload.event,
      Priority: "3",
    };
    if (settings.markdown) headers["X-Markdown"] = "yes";
    try {
      const response = await fetchImpl(url, { method: "POST", headers, body: part });
      if (!response.ok) {
        return { platform: "ntfy", success: false, error: `ntfy publish failed: HTTP ${response.status}` };
      }
    } catch (error) {
      return { platform: "ntfy", success: false, error: `ntfy publish failed: ${String(error)}` };
    }
  }
  return { platform: "ntfy", success: true };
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

export interface NtfyInboundOptions {
  settings: NtfySettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  /** Waits between reconnects; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Read newline-delimited JSON from the stream and hand each "message" event to onMessage. */
async function readEvents(body: ReadableStream<Uint8Array>, settings: NtfySettings, onMessage: InboundHandler): Promise<void> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
      if (line === "") continue;
      let event: { id?: unknown; event?: unknown; message?: unknown };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.event !== "message" || typeof event.message !== "string" || typeof event.id !== "string") continue;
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  const url = `${settings.serverUrl}/${encodeURIComponent(settings.topic)}/json`;
  let failures = 0;
  while (!signal.aborted) {
    let response: Response;
    try {
      response = await fetchImpl(url, { headers: requestHeaders(settings), signal });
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
      await readEvents(response.body, settings, onMessage);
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
  send: (payload) => sendNtfy(payload),
  async startInbound(onMessage, signal, log) {
    const settings = ntfySettings();
    if (!settings) return;
    for (const warning of ntfyInboundWarnings(settings)) log(warning);
    await runNtfyInbound({ settings, onMessage, signal, log });
  },
};
