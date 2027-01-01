/**
 * Google Chat adapter: receives Chat events from a Cloud Pub/Sub pull subscription and posts messages with the Chat
 * REST API. Settings come from the environment: OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE (path to the service account key
 * JSON), OMC_GOOGLE_CHAT_SUBSCRIPTION (projects/<project>/subscriptions/<name>), OMC_GOOGLE_CHAT_SPACE (spaces/<id>,
 * where notifications and pairing codes are posted). Senders are identified by email; the allow list is
 * OMC_GOOGLE_CHAT_ALLOWED_USERS. Every received Pub/Sub message is acknowledged, including the ones the gate drops.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { InboundMessage } from "../inbound-router.js";
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";

/** Chat limits one text message to 4096 characters; the adapter splits at a smaller size, as the ntfy adapter does. */
export const GOOGLE_CHAT_MAX_MESSAGE_CHARS = 4000;
/** The function name of a choice button; a CARD_CLICKED event with this name carries the chosen label. */
export const GOOGLE_CHAT_CHOICE_FUNCTION = "omc_choice";

const PLATFORM = "google-chat";
const SCOPES = ["https://www.googleapis.com/auth/chat.bot", "https://www.googleapis.com/auth/pubsub"];
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const CHAT_API = "https://chat.googleapis.com/v1";
const PUBSUB_API = "https://pubsub.googleapis.com/v1";
const ASSERTION_LIFETIME_SECONDS = 3600;
/** A cached access token is renewed this long before it expires. */
const TOKEN_RENEW_MARGIN_MS = 60_000;
/** Bound on each token, publish and acknowledge request, so a stalled connection cannot hold the dispatch up. */
const REQUEST_TIMEOUT_MS = 10_000;
/** A received message published longer ago than this is dropped: a command from a stopped listener must not reach a session. */
const MAX_MESSAGE_AGE_MS = 60 * 60 * 1000;
/** A pull ends after this long or when the listener stops. It is longer than the 60 s a long poll may take, so a legitimate poll is not cut short; a stalled pull ends and the loop retries it. */
const PULL_TIMEOUT_MS = 70_000;
const PULL_MAX_MESSAGES = 10;
/** Pause after a pull that returned no messages; the REST pull call returns at once. */
const EMPTY_POLL_MS = 3000;
/** Reconnect pauses after a failed pull, in milliseconds; the last value repeats. */
const RETRY_DELAYS_MS = [2000, 5000, 10000, 30000, 60000];
/** Statuses after which the pull loop stops: the credentials, the permission or the subscription is wrong. */
const STOP_STATUSES = new Set([401, 403, 404]);
const SUBSCRIPTION_PATTERN = /^projects\/[^/]+\/subscriptions\/[^/]+$/;
const SPACE_PATTERN = /^spaces\/[^/]+$/;
const NOT_CONFIGURED =
  "Google Chat is not configured: set OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE, OMC_GOOGLE_CHAT_SUBSCRIPTION and OMC_GOOGLE_CHAT_SPACE";

export interface GoogleChatSettings {
  serviceAccountFile: string;
  subscription: string;
  space: string;
}

export function googleChatSettings(env: NodeJS.ProcessEnv = process.env): GoogleChatSettings | null {
  const serviceAccountFile = env.OMC_GOOGLE_CHAT_SERVICE_ACCOUNT_FILE?.trim();
  const subscription = env.OMC_GOOGLE_CHAT_SUBSCRIPTION?.trim();
  const space = env.OMC_GOOGLE_CHAT_SPACE?.trim();
  if (!serviceAccountFile || !subscription || !space) return null;
  if (!SUBSCRIPTION_PATTERN.test(subscription) || !SPACE_PATTERN.test(space)) return null;
  return { serviceAccountFile, subscription, space };
}

/** Split text into parts of at most GOOGLE_CHAT_MAX_MESSAGE_CHARS characters, never inside a code point. */
export function splitForGoogleChat(text: string): string[] {
  const characters = Array.from(text);
  const parts: string[] = [];
  for (let i = 0; i < characters.length; i += GOOGLE_CHAT_MAX_MESSAGE_CHARS) {
    parts.push(characters.slice(i, i + GOOGLE_CHAT_MAX_MESSAGE_CHARS).join(""));
  }
  return parts.length > 0 ? parts : [""];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

/** Read the key file. A parse error is replaced by a fixed message: the parser may echo part of the key. */
function readServiceAccount(file: string): ServiceAccountKey {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    throw new Error("service account file is not valid JSON");
  }
  const key = typeof parsed === "object" && parsed !== null ? (parsed as Partial<Record<keyof ServiceAccountKey, unknown>>) : {};
  if (typeof key.client_email !== "string" || typeof key.private_key !== "string") {
    throw new Error("service account file lacks client_email or private_key");
  }
  return { client_email: key.client_email, private_key: key.private_key };
}

/** The RS256 JWT that asks Google for an access token of the service account. */
export function signServiceAccountAssertion(key: ServiceAccountKey, nowSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const claims = Buffer.from(
    JSON.stringify({
      iss: key.client_email,
      scope: SCOPES.join(" "),
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + ASSERTION_LIFETIME_SECONDS,
    }),
  ).toString("base64url");
  const input = `${header}.${claims}`;
  const signature = createSign("RSA-SHA256").update(input).sign(key.private_key).toString("base64url");
  return `${input}.${signature}`;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/** Access tokens by key file path; one token serves the sends and the pulls until it nears expiry. */
const tokenCache = new Map<string, CachedToken>();

export async function accessToken(file: string, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): Promise<string> {
  const cached = tokenCache.get(file);
  if (cached && cached.expiresAt - TOKEN_RENEW_MARGIN_MS > now()) return cached.token;
  const assertion = signServiceAccountAssertion(readServiceAccount(file), Math.floor(now() / 1000));
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`token request failed: HTTP ${response.status}`);
  const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== "string" || typeof body.expires_in !== "number") {
    throw new Error("token response lacks access_token or expires_in");
  }
  tokenCache.set(file, { token: body.access_token, expiresAt: now() + body.expires_in * 1000 });
  return body.access_token;
}

function escapeCardText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * One card with a button per option, offered only when the message asks exactly one single-choice question. A click
 * sends the label alone, and the reply injection knows the options of the first question only, so with several
 * questions or a multi-select question the buttons would answer the wrong question. Those messages keep the text only.
 */
export function choiceCards(payload: NotificationPayload): unknown[] {
  if (payload.event !== "ask-user-question") return [];
  const prompts = payload.askUserQuestionPrompts ?? [];
  const prompt = prompts.length === 1 ? prompts[0] : undefined;
  if (!prompt || prompt.multiSelect || prompt.options.length === 0) return [];
  return [
    {
      cardId: "omc-question",
      card: {
        sections: [
          {
            widgets: [
              { textParagraph: { text: escapeCardText(prompt.question) } },
              {
                buttonList: {
                  buttons: prompt.options.map((option) => ({
                    text: option.label,
                    onClick: {
                      action: {
                        function: GOOGLE_CHAT_CHOICE_FUNCTION,
                        parameters: [{ key: "choice", value: option.label }],
                      },
                    },
                  })),
                },
              },
            ],
          },
        ],
      },
    },
  ];
}

/** The name and thread of the message the Chat API created; a field the response lacks is undefined. */
async function createdMessage(response: Response): Promise<{ messageId?: string; threadId?: string }> {
  try {
    const body = (await response.json()) as { name?: unknown; thread?: { name?: unknown } };
    const name = body.name;
    const thread = body.thread?.name;
    return {
      messageId: typeof name === "string" ? name : undefined,
      threadId: typeof thread === "string" ? thread : undefined,
    };
  } catch {
    return {};
  }
}

/** Post the payload to the configured space as one or more messages; stops at the first failed post. Returns the name and thread of the last message posted. */
export async function sendGoogleChat(
  payload: NotificationPayload,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<NotificationResult> {
  const settings = googleChatSettings(env);
  if (!settings) return { platform: PLATFORM, success: false, error: NOT_CONFIGURED };
  let token: string;
  try {
    token = await accessToken(settings.serviceAccountFile, fetchImpl);
  } catch (error) {
    return { platform: PLATFORM, success: false, error: `google chat auth failed: ${errorText(error)}` };
  }
  const cards = choiceCards(payload);
  const parts = splitForGoogleChat(payload.message);
  let messageId: string | undefined;
  let threadId: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const body: Record<string, unknown> = { text: parts[i] };
    if (i === parts.length - 1 && cards.length > 0) body.cardsV2 = cards;
    try {
      const response = await fetchImpl(`${CHAT_API}/${settings.space}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        return { platform: PLATFORM, success: false, error: `google chat publish failed: HTTP ${response.status}` };
      }
      ({ messageId, threadId } = await createdMessage(response));
    } catch (error) {
      return { platform: PLATFORM, success: false, error: `google chat publish failed: ${errorText(error)}` };
    }
  }
  return { platform: PLATFORM, success: true, messageId, threadId };
}

interface ChatUser {
  name?: string;
  email?: string;
  displayName?: string;
}

interface ChatMessage {
  name?: string;
  text?: string;
  argumentText?: string;
  sender?: ChatUser;
  thread?: { name?: string };
  quotedMessageMetadata?: { name?: string };
}

interface ChatEvent {
  type?: string;
  space?: { name?: string };
  message?: ChatMessage;
  user?: ChatUser;
  action?: { actionMethodName?: string; parameters?: { key?: string; value?: string }[] };
}

/**
 * Map one Chat event, given as the base64 data of a Pub/Sub message, to an inbound message. MESSAGE events become the
 * text of the message; a click on a choice button becomes the chosen label, replying to the card message. Other
 * events, unparsable data and senders without an email give null.
 */
export function parseChatEvent(data: string, messageId: string): InboundMessage | null {
  let event: ChatEvent;
  try {
    event = JSON.parse(Buffer.from(data, "base64").toString("utf-8")) as ChatEvent;
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null) return null;
  const chat = event.space?.name;
  const sender = event.user ?? event.message?.sender;
  const senderId = sender?.email;
  if (!chat || !senderId) return null;
  const senderName = sender?.displayName ?? senderId;
  if (event.type === "MESSAGE" && event.message) {
    const message = event.message;
    return {
      platform: PLATFORM,
      chat,
      thread: message.thread?.name,
      senderId,
      sender: senderName,
      messageId,
      text: (message.argumentText ?? message.text ?? "").trim(),
      // A reply in a thread without a quote names the thread; the registry matches it to the notification that started it.
      replyTo: message.quotedMessageMetadata?.name ?? message.thread?.name,
    };
  }
  if (event.type === "CARD_CLICKED" && event.message?.name && event.action?.actionMethodName === GOOGLE_CHAT_CHOICE_FUNCTION) {
    const choice = event.action.parameters?.find((parameter) => parameter.key === "choice")?.value;
    if (choice === undefined) return null;
    return {
      platform: PLATFORM,
      chat,
      thread: event.message.thread?.name,
      senderId,
      sender: senderName,
      messageId,
      text: choice,
      replyTo: event.message.name,
      replyToBot: true,
    };
  }
  return null;
}

interface ReceivedMessage {
  ackId?: unknown;
  message?: { data?: unknown; messageId?: unknown; publishTime?: unknown };
}

/** False when the publish time is missing, unparsable or older than MAX_MESSAGE_AGE_MS. */
function isFresh(publishTime: unknown, nowMs: number): boolean {
  if (typeof publishTime !== "string") return false;
  const publishedMs = Date.parse(publishTime);
  return Number.isFinite(publishedMs) && nowMs - publishedMs <= MAX_MESSAGE_AGE_MS;
}

class GoogleChatHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

async function pullMessages(settings: GoogleChatSettings, fetchImpl: typeof fetch, signal: AbortSignal): Promise<ReceivedMessage[]> {
  const token = await accessToken(settings.serviceAccountFile, fetchImpl);
  // The pull ends at PULL_TIMEOUT_MS or when the listener stops; a timed-out pull throws and the loop retries it.
  const pull = new AbortController();
  const stop = (): void => pull.abort();
  const timer = setTimeout(stop, PULL_TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    const response = await fetchImpl(`${PUBSUB_API}/${settings.subscription}:pull`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ maxMessages: PULL_MAX_MESSAGES }),
      signal: pull.signal,
    });
    if (!response.ok) throw new GoogleChatHttpError(response.status);
    const body = (await response.json()) as { receivedMessages?: unknown };
    return Array.isArray(body.receivedMessages) ? (body.receivedMessages as ReceivedMessage[]) : [];
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

async function acknowledge(settings: GoogleChatSettings, fetchImpl: typeof fetch, ackIds: string[]): Promise<void> {
  if (ackIds.length === 0) return;
  const token = await accessToken(settings.serviceAccountFile, fetchImpl);
  const response = await fetchImpl(`${PUBSUB_API}/${settings.subscription}:acknowledge`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ ackIds }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`acknowledge failed: HTTP ${response.status}`);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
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

export interface GoogleChatInboundOptions {
  settings: GoogleChatSettings;
  onMessage: InboundHandler;
  signal: AbortSignal;
  log: (message: string) => void;
  fetchImpl?: typeof fetch;
  /** Waits between pulls; injected by tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Pull the subscription until the signal aborts. Each received message is acknowledged, so a message the gate drops is
 * not redelivered; a message older than MAX_MESSAGE_AGE_MS is logged and not handed to onMessage. A 401, 403 or 404 ends the loop with one log line; other failures retry.
 */
export async function runGoogleChatInbound(options: GoogleChatInboundOptions): Promise<void> {
  const { settings, onMessage, signal, log } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? delay;
  let failures = 0;
  while (!signal.aborted) {
    let received: ReceivedMessage[];
    try {
      received = await pullMessages(settings, fetchImpl, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof GoogleChatHttpError && STOP_STATUSES.has(error.status)) {
        log(`ERROR: google chat subscription stopped: HTTP ${error.status}`);
        return;
      }
      log(`WARN: google chat pull failed: ${errorText(error)}`);
      await sleep(RETRY_DELAYS_MS[Math.min(failures++, RETRY_DELAYS_MS.length - 1)], signal);
      continue;
    }
    failures = 0;
    if (received.length === 0) {
      await sleep(EMPTY_POLL_MS, signal);
      continue;
    }
    const ackIds: string[] = [];
    for (const item of received) {
      if (typeof item.ackId === "string") ackIds.push(item.ackId);
      const messageId = item.message?.messageId;
      const data = item.message?.data;
      if (typeof messageId !== "string" || typeof data !== "string") continue;
      const publishTime = item.message?.publishTime;
      if (!isFresh(publishTime, Date.now())) {
        log(`WARN: google chat dropped message ${messageId} published ${String(publishTime)}: older than one hour or without a time`);
        continue;
      }
      const message = parseChatEvent(data, messageId);
      if (message) onMessage(message);
    }
    try {
      await acknowledge(settings, fetchImpl, ackIds);
    } catch (error) {
      if (signal.aborted) return;
      log(`WARN: google chat ${errorText(error)}`);
    }
  }
}

export const googleChatAdapter: PlatformAdapter = {
  id: PLATFORM,
  send: (payload) => sendGoogleChat(payload),
  async startInbound(onMessage, signal, log) {
    const settings = googleChatSettings();
    if (!settings) {
      log(`WARN: ${NOT_CONFIGURED}`);
      return;
    }
    await runGoogleChatInbound({ settings, onMessage, signal, log });
  },
};
