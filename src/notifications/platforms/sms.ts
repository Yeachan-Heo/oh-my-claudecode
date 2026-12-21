/**
 * SMS adapter over Twilio. Outbound: the Twilio REST API (Messages.json) sends to OMC_SMS_HOME_CHANNEL. Inbound: a
 * webhook server on OMC_SMS_WEBHOOK_HOST:OMC_SMS_WEBHOOK_PORT (default 127.0.0.1:8080) at /webhooks/twilio, which
 * accepts only POSTs whose X-Twilio-Signature matches the public OMC_SMS_WEBHOOK_URL. The signing scheme, the port
 * variant of the URL, the echo check and the plain-text rules follow hermes-agent plugins/platforms/sms/adapter.py (MIT).
 * Settings: OMC_SMS_ACCOUNT_SID, OMC_SMS_AUTH_TOKEN, OMC_SMS_PHONE_NUMBER (E.164 sender, also the echo filter),
 * OMC_SMS_HOME_CHANNEL (E.164 recipient), OMC_SMS_WEBHOOK_URL, OMC_SMS_WEBHOOK_HOST, OMC_SMS_WEBHOOK_PORT,
 * OMC_SMS_INSECURE_NO_SIGNATURE=true (local development only: skips the signature check; refused unless the webhook
 * host is loopback).
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** One SMS carries at most 1600 characters; longer text is sent as several messages. */
export const SMS_MAX_MESSAGE_CHARS = 1600;
const DEFAULT_WEBHOOK_HOST = "127.0.0.1";
// The default port is the signal-cli daemon's default too: with OMC_SIGNAL and OMC_SMS both on, one of the two cannot bind.
const DEFAULT_WEBHOOK_PORT = 8080;
/** A Twilio request that gets no answer is abandoned after this long, so the hook process can exit. */
const SEND_TIMEOUT_MS = 10_000;
const WEBHOOK_PATH = "/webhooks/twilio";
/** Twilio payloads are small; larger bodies are refused before parsing. */
const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
const TWILIO_API_BASE = "https://api.twilio.com/2010-04-01/Accounts";
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export interface SmsSettings {
  accountSid?: string;
  authToken?: string;
  phoneNumber?: string;
  homeChannel?: string;
  webhookUrl?: string;
  webhookHost: string;
  webhookPort: number;
  insecureNoSignature: boolean;
}

export function smsSettings(env: NodeJS.ProcessEnv = process.env): SmsSettings {
  return {
    accountSid: env.OMC_SMS_ACCOUNT_SID?.trim() || undefined,
    authToken: env.OMC_SMS_AUTH_TOKEN?.trim() || undefined,
    phoneNumber: env.OMC_SMS_PHONE_NUMBER?.trim() || undefined,
    homeChannel: env.OMC_SMS_HOME_CHANNEL?.trim() || undefined,
    webhookUrl: env.OMC_SMS_WEBHOOK_URL?.trim() || undefined,
    webhookHost: env.OMC_SMS_WEBHOOK_HOST?.trim() || DEFAULT_WEBHOOK_HOST,
    webhookPort: env.OMC_SMS_WEBHOOK_PORT?.trim() ? Number(env.OMC_SMS_WEBHOOK_PORT.trim()) : DEFAULT_WEBHOOK_PORT,
    insecureNoSignature: env.OMC_SMS_INSECURE_NO_SIGNATURE === "true",
  };
}

/** Loopback hosts only: the listener is then reachable from this machine alone. */
function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Keeps the country code and the last four digits; a short value is hidden completely. */
export function redactPhone(phone: string): string {
  if (phone.length <= 8) return "****";
  return `${phone.slice(0, 4)}****${phone.slice(-4)}`;
}

/** Plain-text rules: SMS shows markdown as literal characters. Underscore emphasis needs word boundaries. */
const MARKDOWN_SUBSTITUTIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\*\*(.+?)\*\*/gs, "$1"],
  // Emphasis only: an asterisk that touches a path or a word character is part of a file name, not a delimiter.
  [/(?<![\w/.])\*(.+?)\*(?![\w/.])/gs, "$1"],
  [/(?<!\w)__(.+?)__(?!\w)/gs, "$1"],
  [/(?<!\w)_(.+?)_(?!\w)/gs, "$1"],
  [/```[a-z]*\n?/g, ""],
  [/`(.+?)`/g, "$1"],
  [/^#{1,6}\s+/gm, ""],
  [/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)"],
  [/\n{3,}/g, "\n\n"],
];

export function stripMarkdownForSms(text: string): string {
  let result = text;
  for (const [pattern, replacement] of MARKDOWN_SUBSTITUTIONS) result = result.replace(pattern, replacement);
  return result.trim();
}

/** Split into parts of at most SMS_MAX_MESSAGE_CHARS characters, cut at the last newline or space when there is one. */
export function splitForSms(text: string): string[] {
  const parts: string[] = [];
  let rest = text;
  while (Array.from(rest).length > SMS_MAX_MESSAGE_CHARS) {
    const window = Array.from(rest).slice(0, SMS_MAX_MESSAGE_CHARS).join("");
    const boundary = Math.max(window.lastIndexOf("\n"), window.lastIndexOf(" "));
    const cut = boundary > 0 ? boundary : window.length;
    const part = rest.slice(0, cut).trim();
    if (part !== "") parts.push(part);
    rest = rest.slice(cut).trimStart();
  }
  if (rest !== "" || parts.length === 0) parts.push(rest);
  return parts;
}

/** X-Twilio-Signature: HMAC-SHA1 in base64 over the URL, then each form parameter name and value, sorted by name. */
export function twilioSignature(authToken: string, url: string, params: ReadonlyMap<string, string>): string {
  const data = url + [...params.keys()].sort().map((key) => key + (params.get(key) ?? "")).join("");
  return createHmac("sha1", authToken).update(data, "utf-8").digest("base64");
}

/** The same URL with the scheme's default port added or removed; undefined for a non-default port. */
function portVariant(url: string): string | undefined {
  const match = /^(https?:\/\/)([^/?#]+)(.*)$/i.exec(url);
  if (!match) return undefined;
  const [, scheme, authority, rest] = match;
  const defaultPort = scheme.toLowerCase() === "https://" ? "443" : "80";
  const withPort = /^(.*):(\d+)$/.exec(authority);
  if (!withPort) return `${scheme}${authority}:${defaultPort}${rest}`;
  if (withPort[2] === defaultPort) return `${scheme}${withPort[1]}${rest}`;
  return undefined;
}

function equalStrings(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf-8");
  const b = Buffer.from(right, "utf-8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Twilio may sign the URL with or without its default port, so both forms are tried. */
export function validateTwilioSignature(
  authToken: string,
  url: string,
  params: ReadonlyMap<string, string>,
  signature: string,
): boolean {
  const candidates = [url, portVariant(url)].filter((candidate): candidate is string => candidate !== undefined);
  return candidates.some((candidate) => equalStrings(signature, twilioSignature(authToken, candidate, params)));
}

function basicAuthorization(accountSid: string, authToken: string): string {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`, "utf-8").toString("base64")}`;
}

/** Send the payload to the home channel as one or more SMS messages; stops at the first failed one. */
export async function sendSms(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const { accountSid, authToken, phoneNumber, homeChannel } = smsSettings(env);
  if (!accountSid || !authToken || !phoneNumber || !homeChannel) {
    return {
      platform: "sms",
      success: false,
      error: "OMC_SMS_ACCOUNT_SID, OMC_SMS_AUTH_TOKEN, OMC_SMS_PHONE_NUMBER and OMC_SMS_HOME_CHANNEL must be set",
    };
  }
  const url = `${TWILIO_API_BASE}/${encodeURIComponent(accountSid)}/Messages.json`;
  const headers = {
    Authorization: basicAuthorization(accountSid, authToken),
    "Content-Type": "application/x-www-form-urlencoded",
  };
  for (const part of splitForSms(stripMarkdownForSms(payload.message))) {
    const body = new URLSearchParams({ From: phoneNumber, To: homeChannel, Body: part }).toString();
    try {
      const response = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
      if (!response.ok) {
        return { platform: "sms", success: false, error: `Twilio send failed: HTTP ${response.status}` };
      }
    } catch (error) {
      return { platform: "sms", success: false, error: `Twilio send failed: ${String(error)}` };
    }
  }
  return { platform: "sms", success: true };
}

type SignatureCheck = (params: ReadonlyMap<string, string>, signature: string) => boolean;

interface WebhookContext {
  ownNumber: string;
  verifySignature?: SignatureCheck;
  onMessage: InboundHandler;
  log: (message: string) => void;
}

/** Decide one parsed Twilio POST: returns the HTTP status. Pure apart from the handler and the log. */
function handleTwilioForm(raw: string, signature: string | undefined, context: WebhookContext): number {
  const params = new Map<string, string>();
  new URLSearchParams(raw).forEach((value, key) => {
    if (!params.has(key)) params.set(key, value);
  });
  if (context.verifySignature) {
    if (!signature) {
      context.log("WARN: SMS webhook rejected: missing X-Twilio-Signature");
      return 403;
    }
    if (!context.verifySignature(params, signature)) {
      context.log("WARN: SMS webhook rejected: invalid Twilio signature");
      return 403;
    }
  }
  const from = params.get("From")?.trim() ?? "";
  const text = params.get("Body")?.trim() ?? "";
  const messageSid = params.get("MessageSid")?.trim() ?? "";
  if (messageSid === "") return 400;
  if (from === "" || text === "") return 200;
  if (from === context.ownNumber) {
    context.log(`SMS message from own number ${redactPhone(from)} ignored`);
    return 200;
  }
  context.log(`SMS inbound from ${redactPhone(from)}`);
  context.onMessage({ platform: "sms", chat: from, senderId: from, sender: from, messageId: messageSid, text });
  return 200;
}

function respond(response: ServerResponse, status: number): void {
  if (status === 200) {
    response.writeHead(200, { "Content-Type": "application/xml" });
    response.end(EMPTY_TWIML);
    return;
  }
  response.writeHead(status, { "Content-Type": "text/plain" });
  response.end();
}

function handleRequest(request: IncomingMessage, response: ServerResponse, context: WebhookContext): void {
  if (request.url?.split("?")[0] !== WEBHOOK_PATH) {
    respond(response, 404);
    return;
  }
  if (request.method !== "POST") {
    respond(response, 405);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  request.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MAX_WEBHOOK_BODY_BYTES) chunks.push(chunk);
  });
  request.on("error", (error) => context.log(`WARN: SMS webhook request failed: ${String(error)}`));
  request.on("end", () => {
    if (size > MAX_WEBHOOK_BODY_BYTES) {
      respond(response, 413);
      return;
    }
    const header = request.headers["x-twilio-signature"];
    const status = handleTwilioForm(
      Buffer.concat(chunks).toString("utf-8"),
      typeof header === "string" ? header : undefined,
      context,
    );
    respond(response, status);
  });
}

export interface SmsWebhookOptions {
  settings: SmsSettings;
  onMessage: InboundHandler;
  log: (message: string) => void;
}

export interface SmsWebhook {
  /** The bound port; differs from the setting when the setting is 0. */
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Start the Twilio webhook. Refuses to start without OMC_SMS_WEBHOOK_URL, the auth token and the own number, unless
 * signature validation is switched off for development.
 */
export async function startSmsWebhook(options: SmsWebhookOptions): Promise<SmsWebhook> {
  const { settings, onMessage, log } = options;
  if (settings.phoneNumber === undefined) {
    throw new Error("OMC_SMS_PHONE_NUMBER is required to ignore messages from the own number");
  }
  if (!Number.isInteger(settings.webhookPort) || settings.webhookPort < 0 || settings.webhookPort > 65535) {
    throw new Error("OMC_SMS_WEBHOOK_PORT must be a port number");
  }
  let verifySignature: SignatureCheck | undefined;
  if (settings.insecureNoSignature) {
    if (!isLoopbackHost(settings.webhookHost)) {
      throw new Error("OMC_SMS_INSECURE_NO_SIGNATURE=true is allowed only with a loopback OMC_SMS_WEBHOOK_HOST");
    }
    log("WARN: SMS webhook signature validation is disabled (OMC_SMS_INSECURE_NO_SIGNATURE=true)");
  } else {
    const { authToken, webhookUrl } = settings;
    if (webhookUrl === undefined) {
      throw new Error(
        "OMC_SMS_WEBHOOK_URL is required for Twilio signature validation (the public URL set in the Twilio console)",
      );
    }
    if (authToken === undefined) throw new Error("OMC_SMS_AUTH_TOKEN is required for Twilio signature validation");
    verifySignature = (params, signature) => validateTwilioSignature(authToken, webhookUrl, params, signature);
  }

  const context: WebhookContext = { ownNumber: settings.phoneNumber, verifySignature, onMessage, log };
  const server = createServer((request, response) => handleRequest(request, response, context));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(settings.webhookPort, settings.webhookHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  log(`SMS webhook listening on ${settings.webhookHost}:${port}, from: ${redactPhone(settings.phoneNumber)}`);
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

export const smsAdapter: PlatformAdapter = {
  id: "sms",
  send: (payload) => sendSms(payload),
  async startInbound(onMessage, signal, log) {
    const hook = await startSmsWebhook({ settings: smsSettings(), onMessage, log });
    try {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      await hook.close();
    }
  },
};
