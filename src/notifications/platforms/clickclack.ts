/**
 * ClickClack adapter. Inbound: the realtime socket of OMC_CLICKCLACK_URL for the workspace OMC_CLICKCLACK_WORKSPACE,
 * opened with the bot token in the Authorization header. A message.created or thread.reply_created event carries the
 * message; the bot's own messages are dropped and the sender gate applies. Outbound: the message is posted to the channel
 * OMC_CLICKCLACK_HOME_CHANNEL through the REST API, as the reference client does; the socket is inbound only.
 * Settings: OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN, OMC_CLICKCLACK_WORKSPACE, OMC_CLICKCLACK_BOT_USER_ID (optional),
 * OMC_CLICKCLACK_HOME_CHANNEL.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
import { pairRefusedSender } from "./webhook-channel.js";
import { openWebSocket, type WsOptions } from "./ws-client.js";

const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface ClickClackSettings {
  baseUrl?: string;
  token?: string;
  workspace?: string;
  botUserId?: string;
  homeChannel?: string;
}

export function clickclackSettings(env: NodeJS.ProcessEnv = process.env): ClickClackSettings {
  return {
    baseUrl: env.OMC_CLICKCLACK_URL?.trim().replace(/\/+$/, "") || undefined,
    token: env.OMC_CLICKCLACK_TOKEN?.trim() || undefined,
    workspace: env.OMC_CLICKCLACK_WORKSPACE?.trim() || undefined,
    botUserId: env.OMC_CLICKCLACK_BOT_USER_ID?.trim() || undefined,
    homeChannel: env.OMC_CLICKCLACK_HOME_CHANNEL?.trim() || undefined,
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface ClickClackEvent {
  type?: unknown;
  payload?: {
    message?: ClickClackMessage;
  } & ClickClackMessage;
}

interface ClickClackMessage {
  id?: unknown;
  body?: unknown;
  author_id?: unknown;
  channel_id?: unknown;
  direct_conversation_id?: unknown;
  author?: { display_name?: unknown; name?: unknown };
}

/** The inbound message of one realtime event, or null for an event that is not a new message to answer. */
export function clickclackInbound(eventText: string, botUserId?: string): InboundMessage | null {
  const event = JSON.parse(eventText) as ClickClackEvent;
  if (event.type !== "message.created" && event.type !== "thread.reply_created") return null;
  const message = event.payload?.message ?? event.payload;
  if (!message) return null;
  const id = text(message.id);
  const body = text(message.body).trim();
  const author = text(message.author_id);
  const chat = text(message.channel_id) || text(message.direct_conversation_id);
  if (id === "" || body === "" || author === "" || chat === "") return null;
  if (botUserId !== undefined && author === botUserId) return null;
  const name = text(message.author?.display_name) || text(message.author?.name) || author;
  return { platform: "clickclack", chat, senderId: author, sender: name, messageId: id, text: body };
}

export interface ClickClackInboundOptions {
  settings: ClickClackSettings & { baseUrl: string; token: string; workspace: string };
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  senderAllowed: (senderId: string) => boolean;
  /** Called with the sender id of each live message the gate refuses: the pairing hook. Not called without the bot's id. */
  refused?: (senderId: string) => void;
  connect?: WsOptions["connect"];
}

/** Keeps one realtime connection open until the signal aborts; a closed connection is reopened after RETRY_MS. */
export async function runClickClackInbound(options: ClickClackInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log, senderAllowed, refused } = options;
  const url = new URL(`${settings.baseUrl}/api/realtime/ws`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("workspace_id", settings.workspace);
  while (!signal.aborted) {
    await new Promise<void>((resolve) => {
      openWebSocket({
        url: url.toString(),
        headers: { Authorization: `Bearer ${settings.token}` },
        connect: options.connect,
        signal,
        onMessage: (eventText) => {
          let message: InboundMessage | null;
          try {
            message = clickclackInbound(eventText, settings.botUserId);
          } catch {
            log("WARN: ClickClack event skipped: not JSON");
            return;
          }
          if (!message) return;
          if (senderAllowed(message.senderId)) {
            void onMessage(message);
          } else if (settings.botUserId !== undefined) {
            // Without the bot's id its own messages look like a stranger's, so a refusal starts no pairing.
            refused?.(message.senderId);
          }
        },
        onClose: resolve,
      }).then(
        () => undefined,
        (error: unknown) => {
          log(`WARN: ClickClack socket failed: ${String(error)}`);
          resolve();
        },
      );
    });
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      const timer = setTimeout(wake, RETRY_MS);
      signal.addEventListener("abort", wake, { once: true });
    });
  }
}

/** Posts the notification to the home channel. */
export async function sendClickClack(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const { baseUrl, token, homeChannel } = clickclackSettings(env);
  if (!baseUrl || !token || !homeChannel) {
    return {
      platform: "clickclack",
      success: false,
      error: "OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN and OMC_CLICKCLACK_HOME_CHANNEL must be set",
    };
  }
  try {
    const response = await fetchImpl(`${baseUrl}/api/channels/${encodeURIComponent(homeChannel)}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ body: payload.message, body_format: "markdown" }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      return { platform: "clickclack", success: false, error: `ClickClack send failed: HTTP ${response.status}` };
    }
  } catch (error) {
    return { platform: "clickclack", success: false, error: `ClickClack send failed: ${String(error)}` };
  }
  return { platform: "clickclack", success: true };
}

export const clickclackAdapter: PlatformAdapter = {
  id: "clickclack",
  send: (payload) => sendClickClack(payload),
  async startInbound(onMessage, signal, log) {
    const settings = clickclackSettings();
    if (!settings.baseUrl || !settings.token || !settings.workspace) {
      log("ERROR: ClickClack listener not started: OMC_CLICKCLACK_URL, OMC_CLICKCLACK_TOKEN and OMC_CLICKCLACK_WORKSPACE are required");
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await runClickClackInbound({
      settings: { ...settings, baseUrl: settings.baseUrl, token: settings.token, workspace: settings.workspace },
      onMessage,
      signal,
      log,
      senderAllowed: (senderId) => senderAllowed("clickclack", senderId),
      refused: pairRefusedSender(clickclackAdapter, log),
    });
  },
};
