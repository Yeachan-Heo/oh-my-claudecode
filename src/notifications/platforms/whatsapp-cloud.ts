/**
 * WhatsApp Cloud API adapter (Meta Graph API). Outbound: text and approval buttons posted to
 * graph.facebook.com/<version>/<phone number id>/messages. Inbound: Meta's webhook at WHATSAPP_CLOUD_PATH on
 * OMC_WHATSAPP_CLOUD_HOST:OMC_WHATSAPP_CLOUD_PORT (default 127.0.0.1:8652); a public HTTPS address in front of it is the
 * owner's own tunnel. Settings are read from OMC_WHATSAPP_CLOUD_* variables; the adapter is active only with
 * OMC_WHATSAPP_CLOUD=1, and senders are listed in OMC_WHATSAPP_CLOUD_ALLOWED_USERS. Images, audio and documents are
 * downloaded by media id and go through the channel media classifier and limits when OMC_CHANNEL_MEDIA=1.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import { verifySignature } from "../../lib/hmac-signature.js";
import { getGlobalOmcStatePath } from "../../utils/paths.js";
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  AttachmentTooLargeError,
  channelMediaEnabled,
  mediaLimitBytes,
  messageText,
  renderInboundParts,
  type InboundFile,
} from "../inbound-media.js";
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
const GRAPH_ORIGIN = "https://graph.facebook.com";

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
  const response = await fetchImpl(`${GRAPH_ORIGIN}/${settings.apiVersion}/${settings.phoneNumberId}/messages`, {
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

/**
 * The read receipt and typing indicator of an inbound message, sent while it is handled. Best effort: a failure never
 * drops the message. This is the adapter's beforePrompt hook.
 */
export async function whatsAppCloudBeforePrompt(
  message: InboundMessage,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const settings = whatsAppCloudSettings(env);
  if (settings.phoneNumberId && settings.accessToken) {
    try {
      await postToGraph(
        settings,
        { messaging_product: "whatsapp", status: "read", message_id: message.messageId, typing_indicator: { type: "text" } },
        fetchImpl,
      );
    } catch {
      // A missing receipt is not a failed message.
    }
  }
  return true;
}

interface CloudContact {
  wa_id?: unknown;
  profile?: { name?: unknown };
}

interface CloudMedia {
  id?: unknown;
  mime_type?: unknown;
  filename?: unknown;
  caption?: unknown;
}

interface CloudMessage {
  from?: unknown;
  id?: unknown;
  type?: unknown;
  text?: { body?: unknown };
  interactive?: { type?: unknown; button_reply?: { id?: unknown } };
  context?: { id?: unknown };
  image?: CloudMedia;
  audio?: CloudMedia;
  document?: CloudMedia;
}

interface CloudEnvelope {
  entry?: Array<{
    id?: unknown;
    changes?: Array<{ field?: unknown; value?: { contacts?: CloudContact[]; messages?: CloudMessage[] } }>;
  }>;
}

/** The media object of an image, audio (voice notes included) or document message. */
function mediaOf(message: CloudMessage): CloudMedia | undefined {
  if (message.type === "image") return message.image;
  if (message.type === "audio") return message.audio;
  if (message.type === "document") return message.document;
  return undefined;
}

/** The text of one inbound message: its body, the decision word of a button tap, or the caption of a media message. */
function cloudText(message: CloudMessage): string {
  if (message.type === "text") return typeof message.text?.body === "string" ? message.text.body.trim() : "";
  if (message.type === "interactive" && message.interactive?.type === "button_reply") {
    const id = message.interactive.button_reply?.id;
    return typeof id === "string" ? id.split(":")[0].trim() : "";
  }
  const caption = mediaOf(message)?.caption;
  return typeof caption === "string" ? caption.trim() : "";
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "application/pdf": ".pdf",
};

/** The file of a media object: downloaded by media id with the bearer token, refused above the size limit. */
function cloudFile(media: CloudMedia, context: CloudContext): InboundFile | null {
  if (typeof media.id !== "string" || media.id === "") return null;
  const mediaId = media.id;
  const mime = typeof media.mime_type === "string" ? media.mime_type : undefined;
  const name =
    typeof media.filename === "string" && media.filename !== "" ? media.filename : `${mediaId}${EXTENSIONS[mime ?? ""] ?? ""}`;
  const authorization = { Authorization: `Bearer ${context.settings.accessToken}` };
  return {
    name,
    mime,
    async download(dest, maxBytes) {
      const lookup = await context.fetchImpl(`${GRAPH_ORIGIN}/${context.settings.apiVersion}/${mediaId}`, {
        headers: authorization,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!lookup.ok) throw new Error(`media lookup failed: HTTP ${lookup.status}`);
      const meta = (await lookup.json()) as { url?: unknown; file_size?: unknown };
      if (typeof meta.url !== "string") throw new Error("media has no url");
      if (typeof meta.file_size === "number" && meta.file_size > maxBytes) throw new AttachmentTooLargeError();
      const response = await context.fetchImpl(meta.url, {
        headers: authorization,
        signal: AbortSignal.timeout(ATTACHMENT_DOWNLOAD_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`media download failed: HTTP ${response.status}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxBytes) throw new AttachmentTooLargeError();
      writeFileSync(dest, bytes, { mode: 0o600 });
    },
  };
}

interface CloudContext {
  settings: WhatsAppCloudSettings;
  fetchImpl: typeof fetch;
  inboxDir: string;
}

/** The inbound message of one Cloud API message, or null for a message with nothing to act on. */
async function cloudInbound(
  message: CloudMessage,
  contacts: CloudContact[],
  context: CloudContext,
): Promise<InboundMessage | null> {
  if (typeof message.from !== "string" || message.from === "") return null;
  if (typeof message.id !== "string" || message.id === "") return null;
  const media = mediaOf(message);
  const file = media && channelMediaEnabled() ? cloudFile(media, context) : null;
  const parts = file
    ? await renderInboundParts([file], {
        inboxDir: join(context.inboxDir, message.id.replace(/[^A-Za-z0-9_.-]/g, "_")),
        maxBytes: mediaLimitBytes(undefined),
        transcribe: async (audioPath) => (await import("../channel-audio.js")).transcribeChannelAudio(audioPath),
      })
    : [];
  const text = messageText(cloudText(message), file ? 1 : 0, parts);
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
 * The messages of one verified webhook body. Only the configured business account counts; without the account id no
 * message is accepted. Status updates carry no messages and yield none.
 */
async function parseWhatsAppCloudBody(body: string, context: CloudContext): Promise<InboundMessage[]> {
  const envelope = JSON.parse(body) as CloudEnvelope;
  if (context.settings.wabaId === undefined) return [];
  const messages: InboundMessage[] = [];
  for (const entry of envelope.entry ?? []) {
    if (entry.id !== context.settings.wabaId) continue;
    for (const change of entry.changes ?? []) {
      if (change.field !== "messages") continue;
      const contacts = change.value?.contacts ?? [];
      for (const message of change.value?.messages ?? []) {
        const inbound = await cloudInbound(message, contacts, context);
        if (inbound) messages.push(inbound);
      }
    }
  }
  return messages;
}

export interface WhatsAppCloudRouteOptions {
  settings: WhatsAppCloudSettings;
  /** Transport for the Graph API calls: the message and media lookups and downloads. */
  fetchImpl?: typeof fetch;
  /** Root of the per-message directories where downloaded media is saved. */
  inboxDir: string;
}

/** The Meta webhook: GET answers the subscription challenge, POST is checked by the app secret, then parsed. */
export function whatsAppCloudRoute(options: WhatsAppCloudRouteOptions): WebhookRoute {
  const { settings } = options;
  const context: CloudContext = { settings, fetchImpl: options.fetchImpl ?? fetch, inboxDir: options.inboxDir };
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
    parse: (body) => parseWhatsAppCloudBody(body, context),
  };
}

export const whatsAppCloudAdapter: PlatformAdapter = {
  id: "whatsapp-cloud",
  durableInbound: true,
  beforePrompt: (message) => whatsAppCloudBeforePrompt(message),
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
        route: whatsAppCloudRoute({ settings, inboxDir: getGlobalOmcStatePath("notify", "whatsapp-cloud-inbox") }),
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
