/**
 * Nextcloud Talk adapter. Inbound: a bot webhook on OMC_NEXTCLOUD_TALK_HOST:OMC_NEXTCLOUD_TALK_PORT at
 * /nextcloud-talk-webhook, accepted only when X-Nextcloud-Talk-Signature is the HMAC-SHA256 of the random header
 * followed by the body, keyed with OMC_NEXTCLOUD_TALK_SECRET. Outbound: the Talk bot message endpoint of
 * OMC_NEXTCLOUD_TALK_BASE_URL for the room OMC_NEXTCLOUD_TALK_ROOM, signed the same way over the message text.
 * Settings: OMC_NEXTCLOUD_TALK_SECRET, OMC_NEXTCLOUD_TALK_BASE_URL, OMC_NEXTCLOUD_TALK_ROOM, OMC_NEXTCLOUD_TALK_PORT
 * (default 8647), OMC_NEXTCLOUD_TALK_HOST (default 127.0.0.1). The signing scheme follows the Talk bot API.
 */

import { randomBytes } from "node:crypto";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { PlatformAdapter } from "./registry.js";
import { hmacSha256Hex, pairRefusedSender, safeEqual, serveWebhookUntil, type WebhookRoute } from "./webhook-channel.js";

export const NEXTCLOUD_TALK_PATH = "/nextcloud-talk-webhook";
const DEFAULT_PORT = 8647;
const DEFAULT_HOST = "127.0.0.1";
/** A send gives up after this long, as the other adapters' sends do. */
const SEND_TIMEOUT_MS = 10_000;

export interface NextcloudTalkSettings {
  secret?: string;
  baseUrl?: string;
  room?: string;
  host: string;
  port: number;
}

export function nextcloudTalkSettings(env: NodeJS.ProcessEnv = process.env): NextcloudTalkSettings {
  const port = env.OMC_NEXTCLOUD_TALK_PORT?.trim();
  return {
    secret: env.OMC_NEXTCLOUD_TALK_SECRET?.trim() || undefined,
    baseUrl: env.OMC_NEXTCLOUD_TALK_BASE_URL?.trim().replace(/\/+$/, "") || undefined,
    room: env.OMC_NEXTCLOUD_TALK_ROOM?.trim() || undefined,
    host: env.OMC_NEXTCLOUD_TALK_HOST?.trim() || DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

interface TalkEvent {
  type?: unknown;
  actor?: { type?: unknown; id?: unknown; name?: unknown };
  object?: { id?: unknown; content?: unknown };
  target?: { id?: unknown };
}

/** Verifies the signature before the body is parsed; parses only "Create" events from people. */
export function nextcloudTalkRoute(secret: string): WebhookRoute {
  return {
    path: NEXTCLOUD_TALK_PATH,
    verify(headers, body) {
      const random = headers["x-nextcloud-talk-random"];
      const signature = headers["x-nextcloud-talk-signature"];
      if (typeof random !== "string" || typeof signature !== "string") return false;
      return safeEqual(signature, hmacSha256Hex(secret, random + body));
    },
    parse(body) {
      const event = JSON.parse(body) as TalkEvent;
      if (event.type !== "Create" || event.actor?.type !== "Person") return [];
      const content = typeof event.object?.content === "string" ? (JSON.parse(event.object.content) as { message?: unknown }) : {};
      const text = typeof content.message === "string" ? content.message.trim() : "";
      const actorId = typeof event.actor.id === "string" ? event.actor.id.replace(/^users\//, "") : "";
      const messageId = event.object?.id === undefined ? "" : String(event.object.id);
      const room = typeof event.target?.id === "string" ? event.target.id : "";
      if (text === "" || actorId === "" || messageId === "" || room === "") return [];
      const message: InboundMessage = {
        platform: "nextcloud-talk",
        chat: room,
        senderId: actorId,
        sender: typeof event.actor.name === "string" ? event.actor.name : actorId,
        messageId,
        text,
      };
      return [message];
    },
  };
}

/** Posts the message to the room as the bot. The random header and the signature cover the message text. */
export async function sendNextcloudTalk(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const { secret, baseUrl, room } = nextcloudTalkSettings(env);
  if (!secret || !baseUrl || !room) {
    return {
      platform: "nextcloud-talk",
      success: false,
      error: "OMC_NEXTCLOUD_TALK_SECRET, OMC_NEXTCLOUD_TALK_BASE_URL and OMC_NEXTCLOUD_TALK_ROOM must be set",
    };
  }
  const random = randomBytes(32).toString("hex");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "OCS-APIRequest": "true",
    "X-Nextcloud-Talk-Bot-Random": random,
    "X-Nextcloud-Talk-Bot-Signature": hmacSha256Hex(secret, random + payload.message),
  };
  const url = `${baseUrl}/ocs/v2.php/apps/spreed/api/v1/bot/${encodeURIComponent(room)}/message`;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({ message: payload.message }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { platform: "nextcloud-talk", success: false, error: `Nextcloud Talk send failed: HTTP ${response.status}` };
    }
  } catch (error) {
    return { platform: "nextcloud-talk", success: false, error: `Nextcloud Talk send failed: ${String(error)}` };
  }
  return { platform: "nextcloud-talk", success: true };
}

export const nextcloudTalkAdapter: PlatformAdapter = {
  id: "nextcloud-talk",
  durableInbound: true,
  send: (payload) => sendNextcloudTalk(payload),
  async startInbound(onMessage, signal, log) {
    const settings = nextcloudTalkSettings();
    if (settings.secret === undefined) {
      log("ERROR: Nextcloud Talk listener not started: OMC_NEXTCLOUD_TALK_SECRET is required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await serveWebhookUntil(
      {
        route: nextcloudTalkRoute(settings.secret),
        host: settings.host,
        port: settings.port,
        allowed: (message) => senderAllowed("nextcloud-talk", message.senderId),
        refused: pairRefusedSender(nextcloudTalkAdapter, log),
        onMessage,
        log,
      },
      signal,
    );
  },
};
