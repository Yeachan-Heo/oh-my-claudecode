/**
 * Zalo Bot adapter. Inbound: a webhook on OMC_ZALO_BOT_HOST:OMC_ZALO_BOT_PORT at /zalo-bot-webhook, accepted only when
 * the X-Bot-Api-Secret-Token header equals OMC_ZALO_BOT_SECRET. Outbound: sendMessage of the Zalo Bot API for the chat
 * OMC_ZALO_BOT_HOME_CHANNEL, with the bot token OMC_ZALO_BOT_TOKEN in the request path (never logged).
 * Settings: OMC_ZALO_BOT_TOKEN, OMC_ZALO_BOT_SECRET, OMC_ZALO_BOT_HOME_CHANNEL, OMC_ZALO_BOT_PORT (default 8649),
 * OMC_ZALO_BOT_HOST (default 127.0.0.1).
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { PlatformAdapter } from "./registry.js";
import { pairRefusedSender, safeEqual, serveWebhookUntil, type WebhookRoute } from "./webhook-channel.js";

export const ZALO_BOT_PATH = "/zalo-bot-webhook";
const API_BASE = "https://bot-api.zaloplatforms.com";
/** A send gives up after this long, as the other adapters' sends do. */
const SEND_TIMEOUT_MS = 10_000;
/** sendMessage takes at most this many characters; a longer message is sent as several messages. */
const ZALO_BOT_MAX_TEXT_CHARS = 2000;
const TEXT_EVENT = "message.text.received";
const DEFAULT_PORT = 8649;
const DEFAULT_HOST = "127.0.0.1";

export interface ZaloBotSettings {
  token?: string;
  secret?: string;
  homeChannel?: string;
  host: string;
  port: number;
}

export function zaloBotSettings(env: NodeJS.ProcessEnv = process.env): ZaloBotSettings {
  const port = env.OMC_ZALO_BOT_PORT?.trim();
  return {
    token: env.OMC_ZALO_BOT_TOKEN?.trim() || undefined,
    secret: env.OMC_ZALO_BOT_SECRET?.trim() || undefined,
    homeChannel: env.OMC_ZALO_BOT_HOME_CHANNEL?.trim() || undefined,
    host: env.OMC_ZALO_BOT_HOST?.trim() || DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

/** The webhook body of Zalo Bot: the event name and the message sit on the top level, as the platform documents them. */
interface ZaloUpdate {
  event_name?: unknown;
  message?: {
    message_id?: unknown;
    from?: { id?: unknown; display_name?: unknown };
    chat?: { id?: unknown };
    text?: unknown;
  };
}

/** The secret header is checked before the body is parsed; only text messages are delivered. */
export function zaloBotRoute(secret: string): WebhookRoute {
  return {
    path: ZALO_BOT_PATH,
    verify(headers) {
      const header = headers["x-bot-api-secret-token"];
      return typeof header === "string" && safeEqual(header, secret);
    },
    parse(body) {
      const update = JSON.parse(body) as ZaloUpdate;
      const message = update.message;
      if (update.event_name !== TEXT_EVENT || !message) return [];
      const text = typeof message.text === "string" ? message.text.trim() : "";
      const senderId = message.from?.id === undefined ? "" : String(message.from.id);
      const chat = message.chat?.id === undefined ? "" : String(message.chat.id);
      const messageId = message.message_id === undefined ? "" : String(message.message_id);
      if (text === "" || senderId === "" || chat === "" || messageId === "") return [];
      const delivered: InboundMessage = {
        platform: "zalo-bot",
        chat,
        senderId,
        sender: typeof message.from?.display_name === "string" ? message.from.display_name : senderId,
        messageId,
        text,
      };
      return [delivered];
    },
  };
}

/** The text in parts of at most ZALO_BOT_MAX_TEXT_CHARS characters, never inside a code point. An empty text is still sent once. */
function splitForZaloBot(text: string): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += ZALO_BOT_MAX_TEXT_CHARS) {
    parts.push(characters.slice(i, i + ZALO_BOT_MAX_TEXT_CHARS).join(""));
  }
  return parts.length > 0 ? parts : [text];
}

/** The answer of sendMessage. Only `ok: true` confirms a message was sent. */
interface ZaloSendResult {
  ok?: unknown;
  error_code?: unknown;
  description?: unknown;
}

/** The reason one part was not sent, or undefined when the API confirmed it (HTTP 2xx and ok: true in the JSON). */
async function sendPart(text: string, token: string, chat: string, fetchImpl: typeof fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(`${API_BASE}/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) return `HTTP ${response.status}`;
    const result = (await response.json().catch(() => null)) as ZaloSendResult | null;
    if (result?.ok === true) return undefined;
    if (result === null) return "no JSON in the response";
    return `error_code ${String(result.error_code)}: ${String(result.description)}`;
  } catch (error) {
    return String(error);
  }
}

/** sendMessage of the Zalo Bot API to the home chat, one call per part. The token stays in the URL and out of every message. */
export async function sendZaloBot(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const { token, homeChannel } = zaloBotSettings(env);
  if (!token || !homeChannel) {
    return { platform: "zalo-bot", success: false, error: "OMC_ZALO_BOT_TOKEN and OMC_ZALO_BOT_HOME_CHANNEL must be set" };
  }
  for (const part of splitForZaloBot(payload.message)) {
    const reason = await sendPart(part, token, homeChannel, fetchImpl);
    // A part that was not sent ends the send: the parts after it are not sent.
    if (reason !== undefined) {
      return { platform: "zalo-bot", success: false, error: `Zalo Bot send failed: ${reason}`.split(token).join("[redacted]") };
    }
  }
  return { platform: "zalo-bot", success: true };
}

export const zaloBotAdapter: PlatformAdapter = {
  id: "zalo-bot",
  durableInbound: true,
  send: (payload) => sendZaloBot(payload),
  async startInbound(onMessage, signal, log) {
    const settings = zaloBotSettings();
    if (settings.secret === undefined) {
      log("ERROR: Zalo Bot listener not started: OMC_ZALO_BOT_SECRET is required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await serveWebhookUntil(
      {
        route: zaloBotRoute(settings.secret),
        host: settings.host,
        port: settings.port,
        allowed: (message) => senderAllowed("zalo-bot", message.senderId),
        refused: pairRefusedSender(zaloBotAdapter, log),
        onMessage,
        log,
      },
      signal,
    );
  },
};
