/**
 * WhatsApp Cloud API adapter (Meta Graph API). Outbound: text and approval buttons posted to
 * graph.facebook.com/<version>/<phone number id>/messages. Inbound: Meta's webhook at WHATSAPP_CLOUD_PATH on
 * OMC_WHATSAPP_CLOUD_HOST:OMC_WHATSAPP_CLOUD_PORT (default 127.0.0.1:8652); a public HTTPS address in front of it is the
 * owner's own tunnel. Settings are read from OMC_WHATSAPP_CLOUD_* variables; the adapter is active only with
 * OMC_WHATSAPP_CLOUD=1, and senders are listed in OMC_WHATSAPP_CLOUD_ALLOWED_USERS.
 */

import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { verifySignature } from "../../lib/hmac-signature.js";
import type { PlatformAdapter } from "./registry.js";
import { safeEqual, serveWebhookUntil, type WebhookRoute } from "./webhook-channel.js";

export const WHATSAPP_CLOUD_PATH = "/whatsapp/webhook";
/** The Cloud API accepts text bodies of up to 4096 characters. */
export const WHATSAPP_CLOUD_MAX_TEXT_CHARS = 4096;
/** An interactive message's body is at most 1024 characters. */
const BUTTON_BODY_MAX_CHARS = 1024;
/** Graph error code for a free-form message sent after the 24 hour customer service window. */
const WINDOW_CLOSED_CODE = 131047;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_API_VERSION = "v20.0";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8652;

export interface WhatsAppCloudSettings {
  phoneNumberId?: string;
  accessToken?: string;
  appSecret?: string;
  verifyToken?: string;
  wabaId?: string;
  homeChannel?: string;
  apiVersion: string;
  host: string;
  port: number;
}

function envValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function whatsAppCloudSettings(env: NodeJS.ProcessEnv = process.env): WhatsAppCloudSettings {
  const port = envValue(env.OMC_WHATSAPP_CLOUD_PORT);
  return {
    phoneNumberId: envValue(env.OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID),
    accessToken: envValue(env.OMC_WHATSAPP_CLOUD_ACCESS_TOKEN),
    appSecret: envValue(env.OMC_WHATSAPP_CLOUD_APP_SECRET),
    verifyToken: envValue(env.OMC_WHATSAPP_CLOUD_VERIFY_TOKEN),
    wabaId: envValue(env.OMC_WHATSAPP_CLOUD_WABA_ID),
    homeChannel: envValue(env.OMC_WHATSAPP_CLOUD_HOME_CHANNEL),
    apiVersion: envValue(env.OMC_WHATSAPP_CLOUD_API_VERSION) ?? DEFAULT_API_VERSION,
    host: envValue(env.OMC_WHATSAPP_CLOUD_HOST) ?? DEFAULT_HOST,
    port: port ? Number(port) : DEFAULT_PORT,
  };
}

/** The text cut into parts of at most maxChars characters, never inside a code point. */
export function splitForWhatsAppCloud(text: string, maxChars = WHATSAPP_CLOUD_MAX_TEXT_CHARS): string[] {
  const characters = Array.from(text.trim());
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += maxChars) {
    parts.push(characters.slice(i, i + maxChars).join(""));
  }
  return parts;
}

function textBody(to: string, text: string): Record<string, unknown> {
  return { messaging_product: "whatsapp", to, type: "text", text: { preview_url: false, body: text } };
}

/** The approval question with two reply buttons. A tap comes back as approve:<activation id> or deny:<activation id>. */
function approvalBody(to: string, text: string, activationId: string): Record<string, unknown> {
  return {
    messaging_product: "whatsapp",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text },
      action: {
        buttons: [
          { type: "reply", reply: { id: `approve:${activationId}`, title: "Approve" } },
          { type: "reply", reply: { id: `deny:${activationId}`, title: "Deny" } },
        ],
      },
    },
  };
}

interface GraphAnswer {
  status: number;
  id?: string;
  errorCode?: number;
}

async function postToGraph(
  settings: WhatsAppCloudSettings,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<GraphAnswer> {
  const response = await fetchImpl(`https://graph.facebook.com/${settings.apiVersion}/${settings.phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${settings.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const reply = (await response.json().catch(() => ({}))) as {
    messages?: Array<{ id?: unknown }>;
    error?: { code?: unknown };
  };
  const id = reply.messages?.[0]?.id;
  const code = reply.error?.code;
  return {
    status: response.status,
    id: typeof id === "string" ? id : undefined,
    errorCode: typeof code === "number" ? code : undefined,
  };
}

/** Sends the notification to the home number. An approval request ends with the two buttons. */
export async function sendWhatsAppCloud(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const settings = whatsAppCloudSettings(env);
  if (!settings.phoneNumberId || !settings.accessToken || !settings.homeChannel) {
    return {
      platform: "whatsapp-cloud",
      success: false,
      error: "OMC_WHATSAPP_CLOUD_PHONE_NUMBER_ID, OMC_WHATSAPP_CLOUD_ACCESS_TOKEN and OMC_WHATSAPP_CLOUD_HOME_CHANNEL must be set",
    };
  }
  const approval = payload.event === "approval-request" ? payload.approval : undefined;
  const parts = splitForWhatsAppCloud(payload.message, approval ? BUTTON_BODY_MAX_CHARS : WHATSAPP_CLOUD_MAX_TEXT_CHARS);
  if (parts.length === 0) return { platform: "whatsapp-cloud", success: false, error: "empty notification text" };
  let messageId: string | undefined;
  try {
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1;
      const body =
        approval && last ? approvalBody(settings.homeChannel, part, approval.activationId) : textBody(settings.homeChannel, part);
      const answer = await postToGraph(settings, body, fetchImpl);
      if (answer.status < 200 || answer.status > 299) {
        if (answer.errorCode === WINDOW_CLOSED_CODE) {
          return { platform: "whatsapp-cloud", success: false, error: "24h window closed" };
        }
        return { platform: "whatsapp-cloud", success: false, error: `WhatsApp Cloud send failed: HTTP ${answer.status}` };
      }
      messageId = answer.id;
    }
  } catch (error) {
    return { platform: "whatsapp-cloud", success: false, error: `WhatsApp Cloud send failed: ${String(error)}` };
  }
  return messageId === undefined
    ? { platform: "whatsapp-cloud", success: true }
    : { platform: "whatsapp-cloud", success: true, messageId };
}

interface CloudContact {
  wa_id?: unknown;
  profile?: { name?: unknown };
}

interface CloudMessage {
  from?: unknown;
  id?: unknown;
  type?: unknown;
  text?: { body?: unknown };
  interactive?: { type?: unknown; button_reply?: { id?: unknown } };
  context?: { id?: unknown };
}

interface CloudEnvelope {
  entry?: Array<{
    id?: unknown;
    changes?: Array<{ field?: unknown; value?: { contacts?: CloudContact[]; messages?: CloudMessage[] } }>;
  }>;
}

/** The text of one inbound message: its body, or the decision word of a button tap. */
function cloudText(message: CloudMessage): string {
  if (message.type === "text") return typeof message.text?.body === "string" ? message.text.body.trim() : "";
  if (message.type === "interactive" && message.interactive?.type === "button_reply") {
    const id = message.interactive.button_reply?.id;
    return typeof id === "string" ? id.split(":")[0].trim() : "";
  }
  return "";
}

/** The inbound message of one Cloud API message, or null for a message with no text to act on. */
export function whatsAppCloudInbound(message: CloudMessage, contacts: CloudContact[]): InboundMessage | null {
  if (typeof message.from !== "string" || message.from === "") return null;
  if (typeof message.id !== "string" || message.id === "") return null;
  const text = cloudText(message);
  if (text === "") return null;
  const contact = contacts.find((item) => item.wa_id === message.from);
  const name = contact?.profile?.name;
  const replyTo = message.context?.id;
  return {
    platform: "whatsapp-cloud",
    chat: message.from,
    senderId: message.from,
    sender: typeof name === "string" && name !== "" ? name : message.from,
    messageId: message.id,
    text,
    ...(typeof replyTo === "string" ? { replyTo } : {}),
  };
}

/**
 * The messages of one verified webhook body. Only the configured business account counts; a body without the account id
 * is refused by ignoring it. Status updates carry no messages and yield none.
 */
function parseWhatsAppCloudBody(body: string, settings: WhatsAppCloudSettings): InboundMessage[] {
  const envelope = JSON.parse(body) as CloudEnvelope;
  if (settings.wabaId === undefined) return [];
  const messages: InboundMessage[] = [];
  for (const entry of envelope.entry ?? []) {
    if (entry.id !== settings.wabaId) continue;
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const contacts = change.value?.contacts ?? [];
      for (const message of change.value?.messages ?? []) {
        const inbound = whatsAppCloudInbound(message, contacts);
        if (inbound) messages.push(inbound);
      }
    }
  }
  return messages;
}

export interface WhatsAppCloudRouteOptions {
  settings: WhatsAppCloudSettings;
  fetchImpl?: typeof fetch;
  /** Directory where downloaded media is saved for the session that receives it. */
  inboxDir?: string;
}

/** The Meta webhook: GET answers the subscription challenge, POST is checked by the app secret, then parsed. */
export function whatsAppCloudRoute(options: WhatsAppCloudRouteOptions): WebhookRoute {
  const { settings } = options;
  return {
    path: WHATSAPP_CLOUD_PATH,
    ready: () => settings.appSecret !== undefined,
    challenge: (query) => {
      const granted =
        query.get("hub.mode") === "subscribe" &&
        settings.verifyToken !== undefined &&
        safeEqual(query.get("hub.verify_token") ?? "", settings.verifyToken);
      return granted ? { status: 200, body: query.get("hub.challenge") ?? "" } : { status: 403, body: "" };
    },
    verify: (headers, body) => {
      const signature = headers["x-hub-signature-256"];
      return settings.appSecret !== undefined && verifySignature(settings.appSecret, body, typeof signature === "string" ? signature : undefined);
    },
    parse: (body) => parseWhatsAppCloudBody(body, settings),
  };
}

export const whatsAppCloudAdapter: PlatformAdapter = {
  id: "whatsapp-cloud",
  durableInbound: true,
  send: (payload) => sendWhatsAppCloud(payload),
  async startInbound(onMessage, signal, log) {
    const settings = whatsAppCloudSettings();
    if (!settings.appSecret || !settings.verifyToken || !settings.wabaId) {
      log(
        "ERROR: WhatsApp Cloud listener not started: OMC_WHATSAPP_CLOUD_APP_SECRET, OMC_WHATSAPP_CLOUD_VERIFY_TOKEN and OMC_WHATSAPP_CLOUD_WABA_ID are required",
      );
      return;
    }
    // Loaded here, not imported: inbound.ts reaches this adapter through the registry, so a static import is a cycle.
    const { senderAllowed } = await import("./inbound.js");
    await serveWebhookUntil(
      {
        route: whatsAppCloudRoute({ settings }),
        host: settings.host,
        port: settings.port,
        allowed: (message) => senderAllowed("whatsapp-cloud", message.senderId),
        onMessage,
        log,
      },
      signal,
    );
  },
};
