/**
 * Synology Chat adapter. Inbound: an outgoing webhook on OMC_SYNOLOGY_CHAT_HOST:OMC_SYNOLOGY_CHAT_PORT at
 * /synology-chat-webhook, accepted only when the form field token equals OMC_SYNOLOGY_CHAT_TOKEN. Outbound: the
 * form field payload (JSON with text) posted to the incoming webhook URL OMC_SYNOLOGY_CHAT_WEBHOOK_URL, which must be
 * https. Settings: OMC_SYNOLOGY_CHAT_TOKEN, OMC_SYNOLOGY_CHAT_WEBHOOK_URL, OMC_SYNOLOGY_CHAT_PORT (default 8648),
 * OMC_SYNOLOGY_CHAT_HOST (default 127.0.0.1).
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { PlatformAdapter } from "./registry.js";
import { pairRefusedSender, safeEqual, serveWebhookUntil, type WebhookRoute } from "./webhook-channel.js";

export const SYNOLOGY_CHAT_PATH = "/synology-chat-webhook";
const DEFAULT_PORT = 8648;
const DEFAULT_HOST = "127.0.0.1";
/** A send gives up after this long, as the other adapters' sends do. */
const SEND_TIMEOUT_MS = 10_000;

/** The reply of an incoming webhook: success false with an error code when the post was refused. */
interface SynologyChatReply {
  success?: unknown;
  error?: { code?: unknown } | null;
}

export interface SynologyChatSettings {
  token?: string;
  webhookUrl?: string;
  host: string;
  port: number;
}

export function synologyChatSettings(env: NodeJS.ProcessEnv = process.env): SynologyChatSettings {
  const port = env.OMC_SYNOLOGY_CHAT_PORT?.trim();
  return {
    token: env.OMC_SYNOLOGY_CHAT_TOKEN?.trim() || undefined,
    webhookUrl: env.OMC_SYNOLOGY_CHAT_WEBHOOK_URL?.trim() || undefined,
    host: env.OMC_SYNOLOGY_CHAT_HOST?.trim() || DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

/** Outgoing webhooks send form fields; the token field is the shared secret. */
export function synologyChatRoute(token: string): WebhookRoute {
  return {
    path: SYNOLOGY_CHAT_PATH,
    verify(_headers, body) {
      return safeEqual(new URLSearchParams(body).get("token") ?? "", token);
    },
    parse(body) {
      const form = new URLSearchParams(body);
      const userId = form.get("user_id")?.trim() ?? "";
      const postId = form.get("post_id")?.trim() ?? "";
      const text = form.get("text")?.trim() ?? "";
      if (userId === "" || postId === "" || text === "") return [];
      const message: InboundMessage = {
        platform: "synology-chat",
        chat: userId,
        senderId: userId,
        sender: form.get("username")?.trim() || userId,
        messageId: postId,
        text,
      };
      return [message];
    },
  };
}

/** The refusal reason when the reply says success: false, otherwise undefined. A reply that is not JSON counts as sent. */
function synologyChatRefusal(reply: string): string | undefined {
  let parsed: SynologyChatReply | null;
  try {
    parsed = JSON.parse(reply) as SynologyChatReply | null;
  } catch {
    return undefined;
  }
  if (parsed?.success !== false) return undefined;
  const code = parsed?.error?.code;
  return code === undefined || code === null ? "refused without an error code" : `error code ${String(code)}`;
}

/** Posts the text as the payload field of the incoming webhook. DSM answers 200 even when it refuses the post. */
export async function sendSynologyChat(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const { webhookUrl } = synologyChatSettings(env);
  if (!webhookUrl) {
    return { platform: "synology-chat", success: false, error: "OMC_SYNOLOGY_CHAT_WEBHOOK_URL is not set" };
  }
  if (new URL(webhookUrl).protocol !== "https:") {
    return { platform: "synology-chat", success: false, error: "OMC_SYNOLOGY_CHAT_WEBHOOK_URL must use https" };
  }
  const body = new URLSearchParams({ payload: JSON.stringify({ text: payload.message }) });
  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { platform: "synology-chat", success: false, error: `Synology Chat send failed: HTTP ${response.status}` };
    }
    const refusal = synologyChatRefusal(await response.text());
    if (refusal !== undefined) {
      return { platform: "synology-chat", success: false, error: `Synology Chat send failed: ${refusal}` };
    }
  } catch (error) {
    return { platform: "synology-chat", success: false, error: `Synology Chat send failed: ${String(error)}` };
  }
  return { platform: "synology-chat", success: true };
}

export const synologyChatAdapter: PlatformAdapter = {
  id: "synology-chat",
  durableInbound: true,
  send: (payload) => sendSynologyChat(payload),
  async startInbound(onMessage, signal, log) {
    const settings = synologyChatSettings();
    if (settings.token === undefined) {
      log("ERROR: Synology Chat listener not started: OMC_SYNOLOGY_CHAT_TOKEN is required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await serveWebhookUntil(
      {
        route: synologyChatRoute(settings.token),
        host: settings.host,
        port: settings.port,
        allowed: (message) => senderAllowed("synology-chat", message.senderId),
        refused: pairRefusedSender(synologyChatAdapter, log),
        onMessage,
        log,
      },
      signal,
    );
  },
};
