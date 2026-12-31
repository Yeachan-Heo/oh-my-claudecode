/**
 * Relay adapter (opt-in: OMC_RELAY=1). The agent holds no platform token: it sends through a relay connector that runs
 * on another machine or account, and it reads replies from the connector's inbound buffer. The connector URL comes from
 * adapters.relay in the notification config and must be https, or plain http to a loopback literal. The bearer secret
 * comes from the 0600 file that `omc relay enroll` writes.
 *
 * The connector API (all under /relay, bearer auth): GET capabilities, POST send, GET inbound?after=&wait=.
 * A failed send is queued in the delivery outbox when OMC_NOTIFY_OUTBOX=1.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { InboundMessage } from "../inbound-router.js";
import { getNotificationConfig } from "../config.js";
import { deliverySessionIds, isAcceptedRelayUrl, maskedQueueBody, outboxEnabled, queueDelivery } from "../outbox.js";
import { readRelaySecret, relayCursorFile, relaySecretFile } from "../../relay/secret-file.js";
import type { NotificationPayload, NotificationResult, RelayAdapterConfig } from "../types.js";
import type { InboundHandler } from "./registry.js";
import { writeSecureJson } from "./secure-json.js";

export const RELAY_PLATFORM_ID = "relay";
/** Long-poll window of one inbound request, in seconds. */
const INBOUND_WAIT_SECONDS = 25;
/**
 * Request budgets, in ms. A relay send is the capabilities lookup plus the send: 11 s in all, which leaves 4 s of the
 * dispatcher's 15 s overall limit for scheduling and for the other platforms' sends.
 */
export const RELAY_CAPABILITIES_TIMEOUT_MS = 3_000;
export const RELAY_SEND_TIMEOUT_MS = 8_000;
const INBOUND_TIMEOUT_MS = (INBOUND_WAIT_SECONDS + 10) * 1000;
/** Reconnect pauses after a failed request, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];

export const RELAY_BUTTONS: readonly { text: string; data: string }[] = [
  { text: "Approve", data: "approve" },
  { text: "Deny", data: "deny" },
];

/** One reply record as the connector serves it from its inbound buffer. */
export interface RelayInboundRecord {
  seq: number;
  platform: string;
  chat: string;
  reply_to_message_id?: string;
  sender: string;
  sender_id: string;
  text: string;
}

export interface RelaySendOptions {
  config: RelayAdapterConfig;
  secret: string;
  fetchImpl?: typeof fetch;
  /** Same key on every attempt of one notification; generated when omitted. */
  idempotencyKey?: string;
  /** The secret file, so a failed send can be queued without the secret. Queueing happens only with OMC_NOTIFY_OUTBOX=1. */
  secretFile?: string;
}

export interface RelayInboundOptions {
  config: RelayAdapterConfig;
  secret: string;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  cursorFile?: string;
  fetchImpl?: typeof fetch;
  /** Waits between retries; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const URL_ERROR = "relay URL must be https, or plain http to a loopback address";

function baseUrl(config: RelayAdapterConfig): string {
  return config.url.replace(/\/+$/, "");
}

function authorization(secret: string): Record<string, string> {
  return { Authorization: `Bearer ${secret}` };
}

/** The connector's capabilities: send and buttons. Empty when the connector cannot be asked. */
export async function relayCapabilities(config: RelayAdapterConfig, secret: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    const response = await fetchImpl(`${baseUrl(config)}/relay/capabilities`, {
      headers: authorization(secret),
      signal: AbortSignal.timeout(RELAY_CAPABILITIES_TIMEOUT_MS),
    });
    if (!response.ok) return [];
    const body = (await response.json()) as { supported_ops?: unknown };
    return Array.isArray(body.supported_ops) ? body.supported_ops.filter((op): op is string => typeof op === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Send one notification through the connector. An approval request carries buttons only when the connector advertises
 * them; otherwise it is plain text. Never throws: the result reports the failure.
 */
export async function sendRelay(payload: NotificationPayload, options: RelaySendOptions): Promise<NotificationResult> {
  const fail = (error: string): NotificationResult => ({ platform: RELAY_PLATFORM_ID, success: false, error });
  const { config, secret } = options;
  if (!isAcceptedRelayUrl(config.url)) return fail(URL_ERROR);

  const fetchImpl = options.fetchImpl ?? fetch;
  const idempotencyKey = options.idempotencyKey ?? randomUUID();
  const buttons =
    payload.event === "approval-request" && (await relayCapabilities(config, secret, fetchImpl)).includes("buttons")
      ? RELAY_BUTTONS.map((button) => ({ ...button }))
      : undefined;
  const body = {
    platform: config.platform ?? "telegram",
    target: config.target ?? "",
    text: payload.message,
    idempotency_key: idempotencyKey,
    ...(buttons ? { buttons } : {}),
  };
  const url = `${baseUrl(config)}/relay/send`;

  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Request-ID": idempotencyKey, ...authorization(secret) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(RELAY_SEND_TIMEOUT_MS),
    });
    // Only the connector's own confirmation counts: a portal or a proxy also answers 2xx, with another body or none.
    const data = ((await response.json().catch(() => null)) ?? {}) as { success?: unknown; message_id?: unknown; error?: unknown };
    if (response.ok && data.success === true) {
      return {
        platform: RELAY_PLATFORM_ID,
        success: true,
        messageId: typeof data.message_id === "string" ? data.message_id : undefined,
      };
    }
    const detail = typeof data.error === "string" && data.error !== "" ? `: ${data.error}` : "";
    const error = `relay send failed: HTTP ${response.status}${detail}`;
    // A 400 is the connector refusing this send (a target outside its chat, a missing key): sending it again gets the same answer.
    if (response.status === 400) return { platform: RELAY_PLATFORM_ID, success: false, error };
    return queueOrFail(options, payload.sessionId, idempotencyKey, url, body, error);
  } catch (error) {
    return queueOrFail(options, payload.sessionId, idempotencyKey, url, body, `relay send failed: ${String(error)}`);
  }
}

function queueOrFail(
  options: RelaySendOptions,
  sessionId: string | undefined,
  id: string,
  url: string,
  body: Record<string, unknown>,
  error: string,
): NotificationResult {
  const queued = outboxEnabled() && options.secretFile !== undefined ? maskedQueueBody(body) : undefined;
  if (queued !== undefined) {
    const createdAt = new Date().toISOString();
    const stored = queueDelivery(id, {
      kind: "notify",
      url,
      method: "POST",
      secretEnv: null,
      bearerFile: options.secretFile,
      sessionIds: deliverySessionIds(sessionId),
      createdAt,
      body: queued,
    });
    const retry = stored ? "queued for retry" : "the retry could not be queued";
    return { platform: RELAY_PLATFORM_ID, success: false, error: `${error}; ${retry}`, ...(stored ? { queued: true as const } : {}) };
  }
  return { platform: RELAY_PLATFORM_ID, success: false, error };
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** The saved position: the last sequence number handled, and the connector buffer that numbered it. */
interface RelayCursor {
  after: number;
  buffer?: string;
}

function readCursor(file: string): RelayCursor {
  try {
    const value = JSON.parse(readFileSync(file, "utf-8")) as { after?: unknown; buffer?: unknown };
    const after = typeof value.after === "number" && Number.isSafeInteger(value.after) && value.after >= 0 ? value.after : 0;
    return { after, buffer: typeof value.buffer === "string" ? value.buffer : undefined };
  } catch {
    return { after: 0 };
  }
}

/** The inbound message as the adapter hands it on: the platform is the adapter, the reply target is kept. */
export function relayInboundMessage(record: RelayInboundRecord, buffer: string): InboundMessage {
  return {
    platform: RELAY_PLATFORM_ID,
    chat: String(record.chat),
    senderId: String(record.sender_id),
    sender: String(record.sender),
    // Sequence numbers restart with each buffer, so the id names the buffer too: the deduper keeps ids for 20 minutes.
    messageId: `${buffer}:${record.seq}`,
    replyTo: record.reply_to_message_id ? String(record.reply_to_message_id) : undefined,
    text: String(record.text),
  };
}

/**
 * Read the connector's inbound buffer until the signal aborts. Each record goes to onMessage in order, and the cursor is
 * saved after it, so a restart resumes after the last handled record. The cursor names the buffer it counts in: when the
 * connector answers from another buffer (a new connector, or a reset one), the agent reads that buffer from its first record.
 */
export async function runRelayInbound(options: RelayInboundOptions): Promise<void> {
  const { config, secret, onMessage, signal, log } = options;
  if (!isAcceptedRelayUrl(config.url)) {
    log(`ERROR: relay inbound not started: ${URL_ERROR}`);
    return;
  }
  const cursorFile = options.cursorFile ?? relayCursorFile();
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  let failures = 0;
  while (!signal.aborted) {
    const cursor = readCursor(cursorFile);
    let page: { messages: RelayInboundRecord[]; buffer: string };
    try {
      const response = await fetchImpl(`${baseUrl(config)}/relay/inbound?after=${cursor.after}&wait=${INBOUND_WAIT_SECONDS}`, {
        headers: authorization(secret),
        signal: AbortSignal.any([signal, AbortSignal.timeout(INBOUND_TIMEOUT_MS)]),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as { messages?: RelayInboundRecord[]; buffer?: unknown };
      if (typeof body.buffer !== "string") throw new Error("the connector did not name its inbound buffer");
      page = { messages: Array.isArray(body.messages) ? body.messages : [], buffer: body.buffer };
      failures = 0;
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: relay inbound request failed: ${String(error)}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    if (cursor.buffer !== undefined && cursor.buffer !== page.buffer) {
      // The saved position counts sequence numbers of another buffer; the page above is not relative to 0, so read again.
      writeSecureJson(cursorFile, { after: 0, buffer: page.buffer });
      continue;
    }
    if (cursor.buffer === undefined) writeSecureJson(cursorFile, { after: cursor.after, buffer: page.buffer });
    for (const record of page.messages) {
      if (signal.aborted) return;
      onMessage(relayInboundMessage(record, page.buffer));
      writeSecureJson(cursorFile, { after: record.seq, buffer: page.buffer });
    }
  }
}

/**
 * The adapter entry points, from the notification config and the enrolled secret. They are function declarations because
 * the adapter object lives in platforms/builtin.ts, which this module's import of the config module loads first.
 */
export async function sendConfiguredRelay(payload: NotificationPayload): Promise<NotificationResult> {
  const config = getNotificationConfig()?.adapters?.relay;
  if (!config?.url) {
    return { platform: RELAY_PLATFORM_ID, success: false, error: "adapters.relay.url is not set" };
  }
  const secretFile = relaySecretFile();
  const secret = readRelaySecret(secretFile);
  if (secret === undefined) {
    return { platform: RELAY_PLATFORM_ID, success: false, error: "relay is not enrolled: run omc relay enroll" };
  }
  return sendRelay(payload, { config, secret, secretFile });
}

export async function startConfiguredRelay(
  onMessage: InboundHandler,
  signal: AbortSignal,
  log: (message: string) => void,
): Promise<void> {
  const config = getNotificationConfig()?.adapters?.relay;
  const secret = readRelaySecret();
  if (!config?.url || secret === undefined) return;
  await runRelayInbound({ config, secret, onMessage, signal, log });
}

export { readRelaySecret };
