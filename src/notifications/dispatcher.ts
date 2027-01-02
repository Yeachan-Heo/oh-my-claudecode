/**
 * Notification Dispatcher
 *
 * Sends notifications to configured platforms (Discord, Telegram, Slack, webhook).
 * All sends are non-blocking with timeouts. Failures are swallowed to avoid
 * blocking hooks.
 */

import { randomUUID } from "node:crypto";
import { request as httpsRequest, type RequestOptions } from "https";
import { chatSessionsEnabled, taskSourceLabel, type ChatTaskChannel } from "./chat-tasks.js";
import { connect as netConnect } from "net";
import { connect as tlsConnect } from "tls";
import { createReadStream, statSync } from "fs";
import { randomBytes } from "crypto";
import { basename } from "path";
import { redactTokens } from "./redact.js";
import type { Socket } from "net";
import type {
  DiscordNotificationConfig,
  DiscordBotNotificationConfig,
  TelegramNotificationConfig,
  SlackNotificationConfig,
  SlackBotNotificationConfig,
  FeishuNotificationConfig,
  WebhookNotificationConfig,
  NotificationPayload,
  NotificationResult,
  NotificationPlatform,
  DispatchResult,
  NotificationConfig,
  NotificationEvent,
  AskUserQuestionPrompt,
} from "./types.js";

import {
  parseMentionAllowedMentions,
  validateMention,
  validateSlackMention,
  validateSlackChannel,
  validateSlackUsername,
} from "./config.js";
import {
  FeishuApiError,
  getTenantToken,
  invalidateTenantToken,
  sendText as sendFeishuText,
} from "./feishu.js";
import { cachedPresenceSensor, defaultPresenceSensor, handoffAllows } from "./platforms/handoff.js";
import { channelMediaEnabled } from "./inbound-media.js";
import { chunkBlock } from "./progress-draft.js";
import { isAdapterActivated, platformAdapters } from "./platforms/registry.js";
import { sendApprovalCard } from "./lark-cards.js";
import { larkProviderEnabled } from "./lark-profiles.js";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import {
  deliverySessionIds,
  drainAfterSuccess,
  isAcceptedWebhookUrl,
  maskedQueueBody,
  outboxEnabled,
  postDelivery,
  queueDelivery,
  resolveSecret,
} from "./outbox.js";
import { renderBodyTemplate } from "./template-engine.js";
import {
  httpRefusalScope,
  httpRetry,
  networkRetry,
  slackRefusalScope,
  slackRetry,
  type RefusalScope,
  type RetryHint,
} from "./send-failure.js";

/** Per-request timeout for individual platform sends */
const SEND_TIMEOUT_MS = 10_000;
/** Fetch limit of the Discord and Slack sends. Above SEND_TIMEOUT_MS, so the connection's own limit reports first. */
const CHAT_FETCH_TIMEOUT_MS = 12_000;
/** Idle limit for the answer to a document upload, which starts once the whole file is sent. */
const DOCUMENT_RESPONSE_TIMEOUT_MS = 60_000;

/** Overall dispatch timeout for all platforms combined. Must be >= SEND_TIMEOUT_MS */
export const DISPATCH_TIMEOUT_MS = 15_000;

/** Time for all parts of one split message together, kept below DISPATCH_TIMEOUT_MS so the other platforms' results survive. */
const CHUNK_SERIES_BUDGET_MS = DISPATCH_TIMEOUT_MS - 2_000;

/** Discord maximum content length */
const DISCORD_MAX_CONTENT_LENGTH = 2000;

/** Telegram's limit for one text message. */
const TELEGRAM_MAX_TEXT_LENGTH = 4096;

/** Slack's default limit for one text message, used when the config names none. */
const SLACK_DEFAULT_TEXT_CHUNK_LIMIT = 8000;

const TELEGRAM_API_HOST = "api.telegram.org";
const TELEGRAM_API_PORT = 443;

function firstEnvValue(names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

function normalizeNoProxyEntry(entry: string): string {
  if (!entry.startsWith("http://") && !entry.startsWith("https://")) {
    return entry;
  }
  try {
    const url = new URL(entry);
    // URL.port drops explicit scheme-default ports, so inspect the raw authority.
    const authority = entry
      .slice(entry.indexOf("://") + 3)
      .split(/[\\/?#]/, 1)[0] ?? "";
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const hasExplicitPort = /:\d+$/.test(hostPort);
    if (!url.port && !hasExplicitPort) return url.hostname.toLowerCase();

    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    return `${url.hostname.toLowerCase()}:${port}`;
  } catch {
    return entry;
  }
}

function shouldBypassProxy(hostname: string, port: number): boolean {
  const noProxy = firstEnvValue(["NO_PROXY", "no_proxy"]);
  if (!noProxy) return false;

  const host = hostname.toLowerCase();

  return noProxy.split(",").some((rawEntry) => {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry) return false;
    if (entry === "*") return true;

    const normalizedEntry = normalizeNoProxyEntry(entry);
    const match = /^(.*?)(?::(\d+))?$/.exec(normalizedEntry);
    if (!match || (match[2] && Number(match[2]) !== port)) return false;
    const entryHost = match[1].startsWith(".") ? match[1].slice(1) : match[1];

    return host === entryHost || host.endsWith(`.${entryHost}`);
  });
}

function getTelegramProxyUrl(): URL | undefined {
  if (shouldBypassProxy(TELEGRAM_API_HOST, TELEGRAM_API_PORT)) return undefined;

  const proxy = firstEnvValue([
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
  ]);
  if (!proxy) return undefined;

  try {
    return new URL(proxy);
  } catch {
    return undefined;
  }
}

/** Decodes a proxy URL credential; a bare '%' that is not an escape is kept as typed. */
function decodeProxyCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function createTelegramProxyConnection(
  proxyUrl: URL,
  timeoutMs: number = SEND_TIMEOUT_MS,
): RequestOptions["createConnection"] {
  return ((
    _options: unknown,
    callback: (err: Error | null, socket?: Socket) => void,
  ) => {
    // URL.hostname keeps the brackets of an IPv6 literal; the socket needs them without.
    const proxyHost = proxyUrl.hostname.replace(/^\[(.*)\]$/, "$1");
    const proxyPort = Number(
      proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80),
    );
    const connectSocket = proxyUrl.protocol === "https:"
      ? tlsConnect({
        host: proxyHost,
        port: proxyPort,
        servername: proxyHost.includes(":") ? undefined : proxyHost,
      })
      : netConnect({ host: proxyHost, port: proxyPort });

    let tlsSocket: Socket | undefined;
    let settled = false;
    const handshakeTimer = setTimeout(() => {
      fail(new Error("Proxy CONNECT timeout"));
    }, timeoutMs);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(handshakeTimer);
      connectSocket.destroy();
      tlsSocket?.destroy();
      callback(error);
    };

    connectSocket.once("error", fail);
    connectSocket.once(proxyUrl.protocol === "https:" ? "secureConnect" : "connect", () => {
      const auth = proxyUrl.username || proxyUrl.password
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeProxyCredential(proxyUrl.username)}:${decodeProxyCredential(proxyUrl.password)}`,
          ).toString("base64")}\r\n`
        : "";
      connectSocket.write(
        `CONNECT ${TELEGRAM_API_HOST}:${TELEGRAM_API_PORT} HTTP/1.1\r\n` +
          `Host: ${TELEGRAM_API_HOST}:${TELEGRAM_API_PORT}\r\n` +
          auth +
          "Connection: close\r\n\r\n",
      );
    });

    let response = Buffer.alloc(0);
    connectSocket.on("data", (chunk: Buffer) => {
      response = Buffer.concat([response, chunk]);
      const headerEnd = response.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const statusLine =
        response.toString("ascii", 0, headerEnd).split("\r\n")[0] || "";
      const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)?.[1];
      if (!status || !status.startsWith("2")) {
        fail(new Error(`Proxy CONNECT failed: ${status || "unknown"}`));
        return;
      }

      connectSocket.removeAllListeners("data");
      connectSocket.removeListener("error", fail);
      tlsSocket = tlsConnect(
        { socket: connectSocket, servername: TELEGRAM_API_HOST },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(handshakeTimer);
          callback(null, tlsSocket);
        },
      );
      tlsSocket.once("error", fail);
    });

    return undefined;
  }) as RequestOptions["createConnection"];
}

/**
 * Request options for a JSON POST to a Telegram Bot API path: IPv4, the send timeout and the configured proxy.
 * Used by sendTelegram and by the channel stream transport (channel-transports.ts).
 */
export function telegramApiRequestOptions(
  path: string,
  bodyLength: number,
  contentType = "application/json",
  timeoutMs: number = SEND_TIMEOUT_MS,
): RequestOptions {
  const options: RequestOptions = {
    hostname: TELEGRAM_API_HOST,
    path,
    method: "POST",
    family: 4, // Force IPv4 - fetch/undici has IPv6 issues on some systems
    headers: {
      "Content-Type": contentType,
      "Content-Length": bodyLength,
    },
    timeout: timeoutMs,
  };

  const proxyUrl = getTelegramProxyUrl();
  if (proxyUrl) {
    options.createConnection = createTelegramProxyConnection(proxyUrl, timeoutMs);
  }

  return options;
}

function telegramRequestOptions(
  bodyLength: number,
  botToken: string,
  timeoutMs: number = SEND_TIMEOUT_MS,
  method: "sendMessage" | TelegramFileUpload["method"] = "sendMessage",
  contentType = "application/json",
): RequestOptions {
  return telegramApiRequestOptions(`/bot${botToken}/${method}`, bodyLength, contentType, timeoutMs);
}

/** Normalized Discord tags as the legacy stop callback sends them: `role:ID` becomes `<@&ID>`, a bare numeric id `<@ID>`. */
export function normalizeDiscordTagList(tagList?: string[]): string[] {
  return (tagList ?? []).map((tag) => tag.trim()).filter(Boolean).map((tag) => {
    if (tag === "@here" || tag === "@everyone") return tag;
    const roleMatch = tag.match(/^role:(\d+)$/);
    if (roleMatch) return `<@&${roleMatch[1]}>`;
    return /^\d+$/.test(tag) ? `<@${tag}>` : tag;
  });
}

/** Telegram tags as the legacy stop callback sends them: each with a leading `@`. */
export function normalizeTelegramTagList(tagList?: string[]): string[] {
  return (tagList ?? []).map((tag) => tag.trim()).filter(Boolean).map((tag) => (tag.startsWith("@") ? tag : `@${tag}`));
}

/** Puts the tags on their own line above the message, as the legacy stop callback does. */
export function prefixMessageWithTags(message: string, tags: string[]): string {
  return tags.length === 0 ? message : `${tags.join(" ")}\n${message}`;
}

/** Discord allowed_mentions extended by what the tags ping: @here and @everyone through parse, `<@ID>` users, `<@&ID>` roles. */
function addTagMentions(
  allowed: { parse: string[]; users?: string[]; roles?: string[] },
  tags: string[],
): { parse: string[]; users?: string[]; roles?: string[] } {
  if (tags.length === 0) return allowed;
  const ids = (pattern: RegExp): string[] =>
    tags.flatMap((tag) => {
      const match = tag.match(pattern);
      return match ? [match[1]] : [];
    });
  const users = [...(allowed.users ?? []), ...ids(/^<@!?(\d+)>$/)];
  const roles = [...(allowed.roles ?? []), ...ids(/^<@&(\d+)>$/)];
  return {
    parse: tags.some((tag) => tag === "@here" || tag === "@everyone") ? ["everyone"] : allowed.parse,
    users: users.length > 0 ? users : undefined,
    roles: roles.length > 0 ? roles : undefined,
  };
}

/**
 * Compose Discord message content with mention prefix.
 * Enforces the 2000-char Discord content limit by truncating the message body.
 * Returns { content, allowed_mentions } ready for the Discord API.
 */
function composeDiscordContent(
  message: string,
  rawMention: string | undefined,
): {
  content: string;
  allowed_mentions: { parse: string[]; users?: string[]; roles?: string[] };
} {
  // Re-validate here: callers may pass a mention that never went through config.ts.
  const mention = validateMention(rawMention);
  const mentionParsed = parseMentionAllowedMentions(mention);
  const allowed_mentions = {
    parse: [] as string[], // disable implicit @everyone/@here
    users: mentionParsed.users,
    roles: mentionParsed.roles,
  };

  let content: string;
  if (mention) {
    const prefix = `${mention}\n`;
    const maxBody = DISCORD_MAX_CONTENT_LENGTH - prefix.length;
    const body =
      message.length > maxBody
        ? message.slice(0, maxBody - 1) + "\u2026"
        : message;
    content = `${prefix}${body}`;
  } else {
    content =
      message.length > DISCORD_MAX_CONTENT_LENGTH
        ? message.slice(0, DISCORD_MAX_CONTENT_LENGTH - 1) + "\u2026"
        : message;
  }

  return { content, allowed_mentions };
}

/**
 * Validate Discord webhook URL.
 * Must be HTTPS from discord.com or discordapp.com.
 */
function validateDiscordUrl(webhookUrl: string): boolean {
  try {
    const url = new URL(webhookUrl);
    const allowedHosts = ["discord.com", "discordapp.com"];
    if (
      !allowedHosts.some(
        (host) => url.hostname === host || url.hostname.endsWith(`.${host}`),
      )
    ) {
      return false;
    }
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validate Telegram bot token format (digits:alphanumeric).
 */
function validateTelegramToken(token: string): boolean {
  return /^[0-9]+:[A-Za-z0-9_-]+$/.test(token);
}

/**
 * Validate Slack webhook URL.
 * Must be HTTPS from hooks.slack.com.
 */
function validateSlackUrl(webhookUrl: string): boolean {
  try {
    const url = new URL(webhookUrl);
    return (
      url.protocol === "https:" &&
      (url.hostname === "hooks.slack.com" ||
        url.hostname.endsWith(".hooks.slack.com"))
    );
  } catch {
    return false;
  }
}

/**
 * Validate generic webhook URL. Must be HTTPS, or plain http to a loopback
 * literal when OMC_NOTIFY_OUTBOX=1.
 */
function validateWebhookUrl(url: string): boolean {
  return isAcceptedWebhookUrl(url);
}

/**
 * The result with its retry hint, when the failure allows a retry. Otherwise the failure is a refusal for good, and the
 * result carries the scope it covers.
 */
function withRetry(result: NotificationResult, retry: RetryHint | undefined, scope: RefusalScope = "part"): NotificationResult {
  return retry ? { ...result, retry } : { ...result, refusal: scope };
}

/** A failed HTTP answer of a chat API, with the retry its status and body allow. */
async function httpFailure(platform: NotificationPlatform, response: Response): Promise<NotificationResult> {
  const body = await response.text().catch(() => undefined);
  return withRetry(
    { platform, success: false, error: `HTTP ${response.status}` },
    httpRetry(response.status, { retryAfter: response.headers.get("Retry-After"), body }),
    httpRefusalScope(response.status),
  );
}

/**
 * Send notification via Discord webhook.
 */
export async function sendDiscord(
  config: DiscordNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled || !config.webhookUrl) {
    return { platform: "discord", success: false, error: "Not configured" };
  }

  if (!validateDiscordUrl(config.webhookUrl)) {
    return {
      platform: "discord",
      success: false,
      error: "Invalid webhook URL",
    };
  }

  try {
    // Legacy tags go on the session-end message only, as the legacy stop callback sends them; other events go untagged.
    const tags = payload.event === "session-end" ? normalizeDiscordTagList(config.tagList) : [];
    const { content, allowed_mentions } = composeDiscordContent(
      prefixMessageWithTags(redactTokens(payload.message, { tokenShapedAuthorization: true }), tags),
      config.mention,
    );
    const body: Record<string, unknown> = { content, allowed_mentions: addTagMentions(allowed_mentions, tags) };
    if (config.username) {
      body.username = config.username;
    }

    const response = await fetch(config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHAT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return await httpFailure("discord", response);
    }

    return { platform: "discord", success: true };
  } catch (error) {
    return {
      platform: "discord",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      retry: networkRetry(error),
    };
  }
}

let taskLabelWarned = false;

/**
 * The task label a result sent to this chat carries when the sender has several named tasks there (OMC_CHAT_SESSIONS=1),
 * before any escaping; "" when none goes out. A chat task file that cannot be read costs the label, never the result.
 */
function taskLabelOf(channel: ChatTaskChannel, chatId: string | undefined, paneId: string | undefined): string {
  if (!chatSessionsEnabled() || chatId === undefined) return "";
  try {
    return taskSourceLabel(channel, chatId, paneId);
  } catch (error) {
    if (!taskLabelWarned) {
      taskLabelWarned = true;
      console.warn(`[notifications] chat task labels are left off: the chat task file cannot be read (${String(error)})`);
    }
    return "";
  }
}

/**
 * Puts the task name in front of a result when the sender has several named tasks in that chat (see taskLabelOf).
 */
function withTaskLabel(
  message: string,
  channel: ChatTaskChannel,
  chatId: string | undefined,
  paneId: string | undefined,
  format: (label: string) => string = (label) => label,
): string {
  const label = taskLabelOf(channel, chatId, paneId);
  return label === "" ? message : `${format(label)}${message}`;
}

/**
 * Escapes a task label for the Telegram parse mode in use. Legacy Markdown (the default) reads an unpaired _, *, ` or [ as the
 * start of an entity, and Telegram then refuses the whole message with HTTP 400. HTML needs no escape for these labels.
 */
function escapeTelegramLabel(label: string, parseMode: string): string {
  return parseMode === "HTML" ? label : label.replace(/[_*`[]/g, "\\$&");
}

/**
 * Send notification via Discord Bot API (token + channel ID). Bot token and channel ID should be resolved in config layer.
 * With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each with the mention; without it the text is cut
 * to one message, as before.
 */
export async function sendDiscordBot(
  config: DiscordBotNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!channelMediaEnabled()) return sendDiscordBotText(config, payload);
  // Each part carries the mention and the task label ahead of its text, so both come off the content limit.
  const overhead =
    (config.mention ? config.mention.length + 1 : 0) + taskLabelOf("discord-bot", config.channelId, payload.tmuxPaneId).length;
  const message = redactTokens(payload.message, { tokenShapedAuthorization: true });
  return sendChunks("discord-bot", chunkBlock(message, DISCORD_MAX_CONTENT_LENGTH - overhead), (text) =>
    sendDiscordBotText(config, { ...payload, message: text }),
  );
}

async function sendDiscordBotText(
  config: DiscordBotNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled) {
    return { platform: "discord-bot", success: false, error: "Not enabled" };
  }

  const botToken = config.botToken;
  const channelId = config.channelId;

  if (!botToken || !channelId) {
    return {
      platform: "discord-bot",
      success: false,
      error: "Missing botToken or channelId",
    };
  }

  try {
    const { content, allowed_mentions } = composeDiscordContent(
      withTaskLabel(redactTokens(payload.message, { tokenShapedAuthorization: true }), "discord-bot", channelId, payload.tmuxPaneId),
      config.mention,
    );
    const url = `https://discord.com/api/v10/channels/${channelId}/messages`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bot ${botToken}`,
      },
      body: JSON.stringify({ content, allowed_mentions }),
      signal: AbortSignal.timeout(CHAT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return await httpFailure("discord-bot", response);
    }

    // NEW: Parse response to extract message ID
    let messageId: string | undefined;
    try {
      const data = (await response.json()) as { id?: string };
      messageId = data?.id;
    } catch {
      // Non-fatal: message was sent, we just can't track it
    }

    return { platform: "discord-bot", success: true, messageId };
  } catch (error) {
    return {
      platform: "discord-bot",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      retry: networkRetry(error),
    };
  }
}

interface TelegramPost {
  result: NotificationResult;
  status?: number;
  description?: string;
}

// One sendMessage call. The answer carries the HTTP status and Telegram's error description, for the caller to decide on a retry.
function postTelegram(botToken: string, message: Record<string, unknown>, timeoutMs: number = SEND_TIMEOUT_MS): Promise<TelegramPost> {
  const body = JSON.stringify(message);
  return new Promise<TelegramPost>((resolve) => {
    let connected = false;
    // The answer's status and headers, kept as soon as they arrive, so a timeout or abort mid-body still classifies by them.
    let responseStatus: number | undefined;
    let responseRetryAfter: string | undefined;
    // Buffered body bytes, so an interrupted non-2xx reply keeps a retry delay Telegram sent only in its body.
    const chunks: Buffer[] = [];
    const transportRetry = (): RetryHint => ({ delivered: connected || responseStatus !== undefined ? "unknown" : "no" });
    // A non-2xx answer whose body never finishes is still a refusal: keep the status, headers and buffered body it carried.
    const settle = (error: string, fallback: RetryHint): void => {
      if (responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300)) {
        resolve({
          result: withRetry(
            { platform: "telegram", success: false, error: `HTTP ${responseStatus}` },
            httpRetry(responseStatus, { retryAfter: responseRetryAfter, body: Buffer.concat(chunks).toString("utf-8") }),
            httpRefusalScope(responseStatus),
          ),
          status: responseStatus,
        });
        return;
      }
      resolve({ result: { platform: "telegram", success: false, error, retry: fallback } });
    };
    const req = httpsRequest(
      telegramRequestOptions(Buffer.byteLength(body), botToken, timeoutMs),
      (res) => {
        responseStatus = res.statusCode;
        const retryAfterHeader = res.headers?.["retry-after"];
        responseRetryAfter = typeof retryAfterHeader === "string" ? retryAfterHeader : undefined;
        // Collect response chunks to parse message_id
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            // Parse response to extract message_id
            let messageId: string | undefined;
            try {
              const parsed = JSON.parse(text);
              if (parsed?.result?.message_id !== undefined) {
                messageId = String(parsed.result.message_id);
              }
            } catch {
              // Non-fatal: message was sent, we just can't track it
            }
            resolve({ result: { platform: "telegram", success: true, messageId } });
          } else {
            let description: string | undefined;
            try {
              const parsed = JSON.parse(text);
              if (typeof parsed?.description === "string") description = parsed.description;
            } catch {
              // Non-JSON error body: no description
            }
            const retryAfter = res.headers?.["retry-after"];
            resolve({
              result: withRetry(
                { platform: "telegram", success: false, error: `HTTP ${res.statusCode}` },
                httpRetry(res.statusCode ?? 0, {
                  retryAfter: typeof retryAfter === "string" ? retryAfter : undefined,
                  body: text,
                }),
                httpRefusalScope(res.statusCode ?? 0),
              ),
              status: res.statusCode,
              description,
            });
          }
        });
        // A response that ends before its body is complete never emits end: resolve on the abort instead.
        const onResponseAborted = (): void => {
          req.destroy();
          settle("Response aborted", transportRetry());
        };
        res.on("aborted", onResponseAborted);
        res.on("error", onResponseAborted);
        res.on("close", () => {
          if (!res.complete) onResponseAborted();
        });
      },
    );

    // Before the connection is up the message cannot have arrived; after it, the answer may have been lost.
    req.on("socket", (s) => {
      if (!s.connecting) {
        connected = true;
      } else {
        s.once("secureConnect", () => {
          connected = true;
        });
      }
    });
    req.on("error", (e) => {
      settle(e.message, transportRetry());
    });
    req.on("timeout", () => {
      req.destroy();
      settle("Request timeout", transportRetry());
    });

    req.write(body);
    req.end();
  });
}

/** Waits for `pending` for at most `ms`. Resolves undefined when the time runs out first; the late result is dropped. */
function withinBudget(pending: Promise<NotificationResult>, ms: number): Promise<NotificationResult | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}

/**
 * Sends the parts of one text in order. The result lists the id of every part that went out, also when a later part
 * failed, so each one can be registered for reply correlation. The parts share one CHUNK_SERIES_BUDGET_MS, so the series
 * ends before the dispatch deadline. The parts carry no mention (the send adds it), so the parts named in `retry.uncertain`
 * and `retry.unsent` are the bare text.
 *
 * A part the platform refused for good is dropped: the series stops there, and the parts after it are the unsent ones, so
 * a repeat sends them and never the dropped part. The result keeps that refusal next to the unsent parts, so the message is
 * not taken as accepted by itself. A refusal of the whole chat ends the series with nothing unsent.
 */
async function sendChunks(
  platform: NotificationPlatform,
  chunks: readonly string[],
  send: (text: string) => Promise<NotificationResult>,
): Promise<NotificationResult> {
  const deadline = Date.now() + CHUNK_SERIES_BUDGET_MS;
  const messageIds: string[] = [];
  let lastText: string | undefined;
  for (const [index, text] of chunks.entries()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      // The deadline passed before this part was tried, so it did not go out.
      return withRetry(
        {
          platform,
          success: false,
          error: "Chunk series timeout",
          messageId: messageIds[messageIds.length - 1],
          messageIds,
        },
        { delivered: "no", unsent: chunks.slice(index) },
      );
    }
    const sent = await withinBudget(send(text), remaining);
    if (sent?.success) {
      if (sent.messageId) messageIds.push(sent.messageId);
      lastText = sent.lastText ?? text;
      continue;
    }
    if (sent !== undefined && sent.retry === undefined) {
      const failure = { platform, success: false, error: sent.error, messageId: messageIds[messageIds.length - 1], messageIds };
      // Refused for the whole chat: the parts after it would be refused too, so none is unsent.
      if (sent.refusal === "chat") return withRetry(failure, undefined, "chat");
      // Refused for this part only: the part is dropped, and the parts after it are unsent. Without any, the refusal is final.
      const after = chunks.slice(index + 1);
      const refused: NotificationResult = { ...failure, refusal: "part" };
      return after.length > 0 ? { ...refused, retry: { delivered: "no", unsent: after } } : refused;
    }
    // A part that ran out of series time or failed with an unknown outcome may already be in the chat: it is the
    // uncertain part, and only the parts after it are unsent.
    const ambiguous = sent === undefined || sent.retry?.delivered === "unknown";
    const unsent = chunks.slice(index + (ambiguous ? 1 : 0));
    const fields: Pick<RetryHint, "uncertain" | "unsent"> = {
      ...(ambiguous && chunks.length > 1 ? { uncertain: chunks[index] } : {}),
      ...(unsent.length > 0 ? { unsent } : {}),
    };
    const retry: RetryHint = sent?.retry ? { ...sent.retry, ...fields } : { delivered: "unknown", ...fields };
    return withRetry(
      {
        platform,
        success: false,
        error: sent?.error ?? "Chunk series timeout",
        messageId: messageIds[messageIds.length - 1],
        messageIds,
      },
      retry,
    );
  }
  return {
    platform,
    success: true,
    messageId: messageIds[messageIds.length - 1],
    messageIds,
    lastText,
  };
}

/** The message ids that reply correlation registers for a result: every part of a split message, also a partial one. */
export function replyMessageIds(result: NotificationResult): string[] {
  if (result.messageIds !== undefined) return result.messageIds;
  return result.success && result.messageId ? [result.messageId] : [];
}

/** The legacy tags of a Telegram message: on the session-end message only. */
function telegramTagsFor(config: TelegramNotificationConfig, payload: NotificationPayload): string[] {
  return payload.event === "session-end" ? normalizeTelegramTagList(config.tagList) : [];
}

/**
 * Characters a Telegram part spends ahead of its text: the tag line and the task label, escaped for the parse mode that
 * sends it. The plain-text retry is never longer than the first attempt, so the first attempt sets the room.
 */
function telegramPartPrefixLength(config: TelegramNotificationConfig, payload: NotificationPayload): number {
  const label = escapeTelegramLabel(taskLabelOf("telegram", config.chatId, payload.tmuxPaneId), config.parseMode || "Markdown");
  return prefixMessageWithTags(label, telegramTagsFor(config, payload)).length;
}

/**
 * Send notification via Telegram bot API. With OMC_CHANNEL_MEDIA=1 a text longer than one message goes out in
 * several messages, cut at line ends; without it the text goes out whole, as before.
 */
export async function sendTelegram(
  config: TelegramNotificationConfig,
  payload: NotificationPayload,
  options: { replyMarkup?: unknown } = {},
): Promise<NotificationResult> {
  if (!channelMediaEnabled()) return sendTelegramText(config, payload, options.replyMarkup);
  // Masked before the split: the parts that a failed series returns to the queue are masked as well.
  const message = redactTokens(payload.message, { tokenShapedAuthorization: true });
  const chunks = chunkBlock(message, TELEGRAM_MAX_TEXT_LENGTH - telegramPartPrefixLength(config, payload));
  let sent = 0;
  // Buttons go once, under the last part of a split message.
  return sendChunks("telegram", chunks, (text) =>
    sendTelegramText(config, { ...payload, message: text }, ++sent === chunks.length ? options.replyMarkup : undefined),
  );
}

/**
 * One Telegram text message. Uses native https module with IPv4 to avoid fetch/undici IPv6 connectivity issues.
 */
async function sendTelegramText(
  config: TelegramNotificationConfig,
  payload: NotificationPayload,
  replyMarkup?: unknown,
): Promise<NotificationResult> {
  if (!config.enabled || !config.botToken || !config.chatId) {
    return { platform: "telegram", success: false, error: "Not configured" };
  }

  if (!validateTelegramToken(config.botToken)) {
    return {
      platform: "telegram",
      success: false,
      error: "Invalid bot token format",
    };
  }

  try {
    const parseMode = config.parseMode || "Markdown";
    // Same rule as sendDiscord: the legacy tags go on the session-end message only.
    const tags = telegramTagsFor(config, payload);
    // The task label is escaped for the parse mode that sends it; the plain-text retry below sends it unescaped.
    const textFor = (mode: string | undefined): string =>
      prefixMessageWithTags(
        withTaskLabel(redactTokens(payload.message, { tokenShapedAuthorization: true }), "telegram", config.chatId, payload.tmuxPaneId, (label) =>
          mode === undefined ? label : escapeTelegramLabel(label, mode),
        ),
        tags,
      );
    const markup = replyMarkup ? { reply_markup: replyMarkup } : {};
    const message = { chat_id: config.chatId, text: textFor(parseMode), ...markup };
    // Both attempts share one SEND_TIMEOUT_MS budget, so a Markdown refusal followed by a plain-text retry cannot outlive
    // the overall dispatch deadline and discard deliveries that already succeeded on other platforms.
    const deadline = Date.now() + SEND_TIMEOUT_MS;
    const sendWithinDeadline = (body: Record<string, unknown>): Promise<TelegramPost> => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // No request was made: the deadline passed before this attempt could connect.
        return Promise.resolve<TelegramPost>({
          result: { platform: "telegram", success: false, error: "Request timeout", retry: { delivered: "no" } },
        });
      }
      return postTelegram(config.botToken, body, remaining);
    };
    let sent = await sendWithinDeadline({ ...message, parse_mode: parseMode });
    // Telegram refuses Markdown it cannot parse (an unpaired _, * or backtick) with HTTP 400. The same text is then sent once
    // as plain text, so the user still gets the message.
    if (sent.status === 400 && /can't parse entities/i.test(sent.description ?? "")) {
      sent = await sendWithinDeadline({ chat_id: config.chatId, text: textFor(undefined), ...markup });
    }
    // The text without the parse-mode escapes of the task label: an edit of the message is sent as plain text, so this is the
    // text it shows. Set on success only; the chat queue records it for a later edit (open-alerts.ts).
    return sent.result.success ? { ...sent.result, lastText: textFor(undefined) } : sent.result;
  } catch (error) {
    return {
      platform: "telegram",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/** Largest file the Bot API accepts through sendDocument. */
const TELEGRAM_MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

export interface TelegramDocumentInput {
  /** Absolute path of a regular file; the caller has checked that it lies inside the project. */
  filePath: string;
  /** Name shown in the chat. Quotes and line breaks are replaced. */
  fileName: string;
  caption?: string;
  /** Message id to reply to, sent as reply_to_message_id. Telegram refuses an id that is not a message of the chat. */
  replyTo?: string;
}

/**
 * Send a file to a Telegram chat with sendDocument. Error texts never contain the bot token.
 */
export async function sendTelegramDocument(
  config: TelegramNotificationConfig,
  input: TelegramDocumentInput,
): Promise<NotificationResult> {
  return uploadTelegramFile(config, {
    method: "sendDocument",
    fileField: "document",
    filePath: input.filePath,
    fileName: input.fileName,
    fields: [
      ...(input.caption ? [["caption", input.caption] as [string, string]] : []),
      ...(input.replyTo ? [["reply_to_message_id", input.replyTo] as [string, string]] : []),
    ],
  });
}

/** How a file is sent to Telegram: as a document, a photo, a video or a voice note. */
export type TelegramUploadKind = "document" | "photo" | "video" | "voice";

const TELEGRAM_UPLOAD_METHOD: Record<TelegramUploadKind, "sendDocument" | "sendPhoto" | "sendVideo" | "sendVoice"> = {
  document: "sendDocument",
  photo: "sendPhoto",
  video: "sendVideo",
  voice: "sendVoice",
};

export interface TelegramFileInput extends TelegramDocumentInput {
  kind: TelegramUploadKind;
}

/**
 * Send a file to a Telegram chat as the kind it names. The caller checks that the bytes fit the kind. Error texts
 * never contain the bot token.
 */
export async function sendTelegramFile(config: TelegramNotificationConfig, input: TelegramFileInput): Promise<NotificationResult> {
  return uploadTelegramFile(config, {
    method: TELEGRAM_UPLOAD_METHOD[input.kind],
    fileField: input.kind,
    filePath: input.filePath,
    fileName: input.fileName,
    fields: input.caption ? [["caption", input.caption]] : [],
  });
}

/** One file of a Telegram multipart upload. `fields` are sent after chat_id, in order. */
interface TelegramFileUpload {
  method: "sendDocument" | "sendPhoto" | "sendVideo" | "sendVoice";
  fileField: TelegramUploadKind;
  filePath: string;
  fileName: string;
  fields: Array<[name: string, value: string]>;
}

/**
 * Streams a file to a Telegram method as multipart/form-data, so it is never held in memory. Each refusal
 * (configuration, token, not a regular file, over the Bot API limit) sends no request.
 */
async function uploadTelegramFile(
  config: TelegramNotificationConfig,
  upload: TelegramFileUpload,
): Promise<NotificationResult> {
  const fail = (error: string, retry?: RetryHint): NotificationResult => ({
    platform: "telegram",
    success: false,
    error: config.botToken ? error.split(config.botToken).join("****") : error,
    ...(retry ? { retry } : {}),
  });

  if (!config.enabled || !config.botToken || !config.chatId) {
    return { platform: "telegram", success: false, error: "Not configured" };
  }
  if (!validateTelegramToken(config.botToken)) {
    return { platform: "telegram", success: false, error: "Invalid bot token format" };
  }

  let size: number;
  try {
    const stats = statSync(upload.filePath);
    if (!stats.isFile()) return fail("Not a regular file");
    if (stats.size > TELEGRAM_MAX_DOCUMENT_BYTES) return fail("File is larger than 50 MiB");
    size = stats.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return fail(`Cannot read file (${code})`);
  }

  const boundary = `omc${randomBytes(16).toString("hex")}`;
  const safeName = upload.fileName.replace(/["\r\n]/g, "_");
  const fieldPart = (name: string, value: string): string =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const head = Buffer.from(
    fieldPart("chat_id", config.chatId) +
      upload.fields.map(([name, value]) => fieldPart(name, value)).join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="${upload.fileField}"; filename="${safeName}"\r\n` +
      "Content-Type: application/octet-stream\r\n\r\n",
    "utf-8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8");

  return new Promise<NotificationResult>((resolve) => {
    let settled = false;
    let fileSent = false;
    let connected = false;
    // The answer's status and headers, kept as soon as they arrive, so a timeout or abort mid-body still classifies by them.
    let responseStatus: number | undefined;
    let responseRetryAfter: string | undefined;
    // Buffered body bytes, so an interrupted non-2xx reply keeps a retry delay Telegram sent only in its body.
    const chunks: Buffer[] = [];

    const req = httpsRequest(
      telegramRequestOptions(
        head.length + size + tail.length,
        config.botToken,
        SEND_TIMEOUT_MS,
        upload.method,
        `multipart/form-data; boundary=${boundary}`,
      ),
      (res) => {
        connected = true;
        responseStatus = res.statusCode;
        const retryAfterHeader = res.headers?.["retry-after"];
        responseRetryAfter = typeof retryAfterHeader === "string" ? retryAfterHeader : undefined;
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            let messageId: string | undefined;
            try {
              const body = JSON.parse(text);
              if (body?.result?.message_id !== undefined) messageId = String(body.result.message_id);
            } catch {
              // Non-fatal: the file was sent, only the message id is lost
            }
            finish({ platform: "telegram", success: true, messageId });
            return;
          }
          let description: string | undefined;
          try {
            const body = JSON.parse(text);
            if (typeof body?.description === "string") description = body.description;
          } catch {
            // Keep the status line only
          }
          const retryAfter = res.headers?.["retry-after"];
          finish(
            withRetry(
              fail(`HTTP ${res.statusCode}${description ? `: ${description}` : ""}`),
              httpRetry(res.statusCode ?? 0, {
                retryAfter: typeof retryAfter === "string" ? retryAfter : undefined,
                body: text,
              }),
              httpRefusalScope(res.statusCode ?? 0),
            ),
          );
        });
      },
    );

    // Every path that ends the upload stops the file read too, so a failed request does not leave the file open.
    // `end` is the last byte, inclusive. An empty file has none: end 0 reads at most one byte, and the size check catches it.
    const fileStream = createReadStream(upload.filePath, { start: 0, end: Math.max(size - 1, 0) });
    let readBytes = 0;
    fileStream.on("data", (chunk: Buffer | string) => {
      readBytes += Buffer.byteLength(chunk);
    });

    function finish(result: NotificationResult): void {
      if (settled) return;
      settled = true;
      fileStream.destroy();
      if (!fileSent) req.destroy();
      resolve(result);
    }

    // Once the whole file is sent over a live connection Telegram may accept it and lose the response;
    // before the connection is up (DNS, connect) nothing can have reached the chat.
    const transportRetry = (): RetryHint => ({
      delivered: connected && (fileSent || responseStatus !== undefined) ? "unknown" : "no",
    });
    // A non-2xx answer whose body never finishes is still a refusal: keep the status, headers and buffered body it carried.
    const receivedRefusal = (): NotificationResult | undefined =>
      responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300)
        ? withRetry(
            fail(`HTTP ${responseStatus}`),
            httpRetry(responseStatus, { retryAfter: responseRetryAfter, body: Buffer.concat(chunks).toString("utf-8") }),
            httpRefusalScope(responseStatus),
          )
        : undefined;
    req.on("socket", (s) => {
      if (!s.connecting) {
        connected = true;
      } else {
        s.once("secureConnect", () => {
          connected = true;
        });
      }
    });
    req.on("error", (e) => {
      finish(receivedRefusal() ?? fail(e.message, transportRetry()));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(receivedRefusal() ?? fail("Request timeout", transportRetry()));
    });
    // A response that ends before its body is complete never emits end: resolve on the abort instead.
    req.on("response", (res) => {
      const onResponseAborted = (): void => {
        req.destroy();
        finish(receivedRefusal() ?? fail("Response aborted", transportRetry()));
      };
      res.on("aborted", onResponseAborted);
      res.on("error", onResponseAborted);
      res.on("close", () => {
        if (!res.complete) onResponseAborted();
      });
    });

    fileStream.on("error", (e) => {
      req.destroy();
      finish(fail(`Cannot read file (${(e as NodeJS.ErrnoException).code ?? "unknown"})`));
    });
    fileStream.on("end", () => {
      if (settled) return;
      // The file changed size between the stat and the read: the declared Content-Length would not match the body.
      if (readBytes !== size) {
        req.destroy();
        finish(fail("File changed while reading"));
        return;
      }
      // The upload is done. Telegram can take longer than the idle limit to answer a large document.
      fileSent = true;
      req.setTimeout(DOCUMENT_RESPONSE_TIMEOUT_MS);
      req.end(tail);
    });
    req.write(head);
    fileStream.pipe(req, { end: false });
  });
}

export interface TelegramVoiceInput {
  /** Absolute path of an OGG/Opus file. The caller removes it after the send. */
  oggPath: string;
  /** Message id of the text notification this voice note answers. */
  replyTo?: string;
}

/** Send an OGG/Opus file to a Telegram chat with sendVoice (a voice note). Error texts never contain the bot token. */
export async function sendTelegramVoice(
  config: TelegramNotificationConfig,
  input: TelegramVoiceInput,
): Promise<NotificationResult> {
  return uploadTelegramFile(config, {
    method: "sendVoice",
    fileField: "voice",
    filePath: input.oggPath,
    fileName: basename(input.oggPath),
    fields: input.replyTo ? [["reply_to_message_id", input.replyTo]] : [],
  });
}

/**
 * Compose Slack message text with mention prefix.
 * Slack mentions use formats like <@U12345678>, <!channel>, <!here>, <!everyone>,
 * or <!subteam^S12345> for user groups.
 *
 * Defense-in-depth: re-validates mention at point of use (config layer validates
 * at read time, but we validate again here to guard against untrusted config).
 */
function composeSlackText(
  message: string,
  mention: string | undefined,
): string {
  const validatedMention = validateSlackMention(mention);
  if (validatedMention) {
    return `${validatedMention}\n${message}`;
  }
  return message;
}

/**
 * Send notification via Slack incoming webhook.
 */
export async function sendSlack(
  config: SlackNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled || !config.webhookUrl) {
    return { platform: "slack", success: false, error: "Not configured" };
  }

  if (!validateSlackUrl(config.webhookUrl)) {
    return { platform: "slack", success: false, error: "Invalid webhook URL" };
  }

  try {
    const text = composeSlackText(redactTokens(payload.message, { tokenShapedAuthorization: true }), config.mention);
    const body: Record<string, unknown> = { text };
    // Defense-in-depth: validate channel/username at point of use to guard
    // against crafted config values containing shell metacharacters or
    // path traversal sequences.
    const validatedChannel = validateSlackChannel(config.channel);
    if (validatedChannel) {
      body.channel = validatedChannel;
    }
    const validatedUsername = validateSlackUsername(config.username);
    if (validatedUsername) {
      body.username = validatedUsername;
    }

    const response = await fetch(config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHAT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return await httpFailure("slack", response);
    }

    return { platform: "slack", success: true };
  } catch (error) {
    return {
      platform: "slack",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      retry: networkRetry(error),
    };
  }
}

/**
 * Send notification via Slack Bot Web API (chat.postMessage). Returns message timestamp (ts) as messageId for reply
 * correlation. With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each
 * with the mention, of at most `textChunkLimit` characters (default 8000); without it the text goes out whole, as before.
 */
export async function sendSlackBot(
  config: SlackBotNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!channelMediaEnabled()) return sendSlackBotText(config, payload);
  const limit = Math.max(1000, config.textChunkLimit ?? SLACK_DEFAULT_TEXT_CHUNK_LIMIT);
  const overhead = composeSlackText("", config.mention).length;
  const message = redactTokens(payload.message, { tokenShapedAuthorization: true });
  return sendChunks("slack-bot", chunkBlock(message, limit - overhead), (text) =>
    sendSlackBotText(config, { ...payload, message: text }),
  );
}

async function sendSlackBotText(
  config: SlackBotNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled) {
    return { platform: "slack-bot", success: false, error: "Not enabled" };
  }

  const botToken = config.botToken;
  const channelId = config.channelId;

  if (!botToken || !channelId) {
    return {
      platform: "slack-bot",
      success: false,
      error: "Missing botToken or channelId",
    };
  }

  try {
    const text = composeSlackText(withTaskLabel(redactTokens(payload.message, { tokenShapedAuthorization: true }), "slack-bot", channelId, payload.tmuxPaneId), config.mention);
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel: channelId, text }),
      signal: AbortSignal.timeout(CHAT_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      return await httpFailure("slack-bot", response);
    }

    const data = ((await response.json()) ?? {}) as { ok: boolean; ts?: string; error?: string };
    if (data.ok !== true) {
      const retry = slackRetry(data.error, response.headers.get("Retry-After"))
        ?? (typeof data.ok !== "boolean" ? { delivered: "unknown" as const } : undefined);
      return withRetry(
        { platform: "slack-bot", success: false, error: data.error || "Slack API error" },
        retry,
        slackRefusalScope(data.error),
      );
    }

    return { platform: "slack-bot", success: true, messageId: data.ts };
  } catch (error) {
    return {
      platform: "slack-bot",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      retry: networkRetry(error),
    };
  }
}

/**
 * Send notification to a Feishu or Lark group chat (IM API, text message).
 * Returns the new message ID for reply correlation. Failures are not retried.
 */
export async function sendFeishu(
  config: FeishuNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled) {
    return { platform: "feishu", success: false, error: "Not enabled" };
  }

  const { appId, appSecret, chatId } = config;
  if (!appId || !appSecret || !chatId) {
    return {
      platform: "feishu",
      success: false,
      error: "Missing appId, appSecret or chatId",
    };
  }

  const domain = config.domain ?? "feishu";
  // The card and the text carry the same masked message, so a token in it never reaches Feishu in clear text.
  const message = redactTokens(payload.message, { tokenShapedAuthorization: true });
  try {
    const token = await getTenantToken({
      fetch,
      appId,
      appSecret,
      domain,
      now: Date.now(),
    });
    // An approval gate is a card with two buttons; the click decides it (lark-cards.ts). Only the card consumer reads the
    // clicks, and it runs with OMC_FEISHU_CONSUME=1; without a listed operator no button could be pressed. Otherwise the
    // gate goes out as text.
    const operators = config.authorizedOpenIds ?? [];
    const clicksRead = larkProviderEnabled(process.env) && process.env.OMC_FEISHU_CONSUME === "1";
    if (payload.approval && operators.length > 0 && clicksRead) {
      const messageId = await sendApprovalCard({
        // The click is read by the reply daemon, which runs in another directory: both use the global state root
        stateDir: getGlobalOmcStateRoot(),
        domain,
        token,
        appId,
        chatId,
        operators,
        approvalRef: payload.approval,
        title: "Approval requested",
        summary: message,
        mention: config.mention,
        nowMs: Date.now(),
      });
      return { platform: "feishu", success: true, messageId };
    }
    const text = config.mention ? `${config.mention} ${message}` : message;
    const messageId = await sendFeishuText({ domain, chatId, text, token });
    return { platform: "feishu", success: true, messageId };
  } catch (error) {
    if (error instanceof FeishuApiError && error.invalidToken) {
      invalidateTenantToken(appId, domain);
    }
    return {
      platform: "feishu",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/**
 * Send notification via generic webhook (POST JSON).
 */
export async function sendWebhook(
  config: WebhookNotificationConfig,
  payload: NotificationPayload,
): Promise<NotificationResult> {
  if (!config.enabled || !config.url) {
    return { platform: "webhook", success: false, error: "Not configured" };
  }

  if (!validateWebhookUrl(config.url)) {
    return {
      platform: "webhook",
      success: false,
      error: "Invalid URL (HTTPS required)",
    };
  }

  const template = config.bodyTemplate;
  if (template !== undefined && (typeof template !== "object" || template === null || Array.isArray(template))) {
    return { platform: "webhook", success: false, error: "bodyTemplate must be a JSON object" };
  }

  const outbox = outboxEnabled();
  let secret: string | undefined;
  if (outbox && config.secretEnv) {
    secret = resolveSecret(config.secretEnv);
    if (secret === undefined) {
      return { platform: "webhook", success: false, error: "Signing secret is not set" };
    }
  }
  const requestId = randomUUID();
  const createdAt = new Date().toISOString();
  const body: Record<string, unknown> =
    template === undefined
      ? {
          event: payload.event,
          session_id: payload.sessionId,
          message: redactTokens(payload.message, { tokenShapedAuthorization: true }),
          timestamp: payload.timestamp,
          tmux_session: payload.tmuxSession,
          project_name: payload.projectName,
          project_path: payload.projectPath,
          modes_used: payload.modesUsed,
          duration_ms: payload.durationMs,
          reason: payload.reason,
          active_mode: payload.activeMode,
          question: payload.question && redactTokens(payload.question, { tokenShapedAuthorization: true }),
          // Every string in the prompts (question, header, option labels and descriptions) is masked.
          ask_user_question_prompts: payload.askUserQuestionPrompts && redactPrompts(payload.askUserQuestionPrompts),
          ...(payload.replyChannel && { channel: payload.replyChannel }),
          ...(payload.replyTarget && { to: payload.replyTarget }),
          ...(payload.replyThread && { thread_id: payload.replyThread }),
        }
      : renderBodyTemplate(template, payload, (text) => redactTokens(text, { tokenShapedAuthorization: true }));

  try {
    const method = config.method || "POST";
    const response = outbox
      ? await postDelivery({
          id: requestId,
          url: config.url,
          method,
          headers: { ...config.headers },
          body,
          createdAt,
          exactBody: template !== undefined,
          secret,
        })
      : await fetch(config.url, {
          method,
          headers: { "Content-Type": "application/json", ...config.headers },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });

    if (!response.ok) {
      const queued = outbox && shouldQueueWebhookStatus(response.status) && queueWebhook(requestId, config, body, createdAt, payload.sessionId);
      return {
        platform: "webhook",
        success: false,
        error: `HTTP ${response.status}`,
        ...(queued ? { queued: true as const } : {}),
      };
    }

    if (outbox) drainAfterSuccess();
    return { platform: "webhook", success: true };
  } catch (error) {
    const queued = outbox && queueWebhook(requestId, config, body, createdAt, payload.sessionId);
    return {
      platform: "webhook",
      success: false,
      error: error instanceof Error ? error.message : "Unknown error",
      ...(queued ? { queued: true as const } : {}),
    };
  }
}

/** Failures worth a later retry: 401, 403, 408, 429 and 5xx. Other 4xx answers would fail again. */
function shouldQueueWebhookStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}

function queueWebhook(
  requestId: string,
  config: WebhookNotificationConfig,
  body: Record<string, unknown>,
  createdAt: string,
  sessionId: string,
): boolean {
  if (config.retry === false) return false;
  // Custom headers may carry credentials, so the queue never stores them (see outbox.ts). A
  // delivery queued without them would be refused on every try and expire silently.
  if (config.headers !== undefined && Object.keys(config.headers).length > 0) return false;
  const queued = maskedQueueBody(body);
  if (queued === undefined) return false;
  return queueDelivery(requestId, {
    kind: "notify",
    url: config.url,
    method: config.method === "PUT" ? "PUT" : "POST",
    secretEnv: config.secretEnv ?? null,
    // The payload's session: a body template may leave session_id out of the body.
    sessionIds: deliverySessionIds(sessionId),
    createdAt,
    ...(config.bodyTemplate !== undefined && { exactBody: true as const }),
    body: queued,
  });
}

/**
 * Get the effective platform config for an event.
 * Event-level config overrides top-level defaults.
 */
export function getEffectivePlatformConfig<T>(
  platform: NotificationPlatform,
  config: NotificationConfig,
  event: NotificationEvent,
): T | undefined {
  const topLevel = config[platform as keyof NotificationConfig] as T | undefined;
  const eventConfig = config.events?.[event];
  const eventPlatform = eventConfig?.[platform as keyof typeof eventConfig];

  // Event-level override merged with top-level defaults.
  // This ensures fields like `mention` are inherited from top-level
  // when the event-level config omits them.
  if (
    eventPlatform &&
    typeof eventPlatform === "object" &&
    "enabled" in eventPlatform
  ) {
    if (topLevel && typeof topLevel === "object") {
      return { ...topLevel, ...eventPlatform } as T;
    }
    return eventPlatform as T;
  }

  // Top-level default
  return topLevel;
}

/** Platforms whose send may already have reached the chat when the dispatch deadline passes: their retry is unknown. */
const TIMED_OUT_CHAT_PLATFORMS = new Set<NotificationPlatform>(["telegram", "discord", "discord-bot", "slack", "slack-bot"]);

/** The result of a send still pending at the dispatch deadline. */
function dispatchTimeout(platform: NotificationPlatform): NotificationResult {
  const result: NotificationResult = { platform, success: false, error: "Dispatch timeout" };
  return TIMED_OUT_CHAT_PLATFORMS.has(platform) ? { ...result, retry: { delivered: "unknown" } } : result;
}

/** Masks every string of the ask-user-question prompts: question, header, option labels and descriptions. */
function redactPrompts(prompts: readonly AskUserQuestionPrompt[]): AskUserQuestionPrompt[] {
  return JSON.parse(JSON.stringify(prompts), (_key, value: unknown) =>
    typeof value === "string" ? redactTokens(value, { tokenShapedAuthorization: true }) : value,
  );
}

/**
 * The payload a chat adapter receives. Adapters send their text as it is, so the text fields are masked here the way the
 * built-in senders mask them. The caller's payload is left unchanged.
 */
function redactedPayload(payload: NotificationPayload): NotificationPayload {
  return {
    ...payload,
    message: redactTokens(payload.message, { tokenShapedAuthorization: true }),
    ...(payload.question !== undefined && { question: redactTokens(payload.question, { tokenShapedAuthorization: true }) }),
    ...(payload.askUserQuestionPrompts !== undefined && { askUserQuestionPrompts: redactPrompts(payload.askUserQuestionPrompts) }),
  };
}

/**
 * Dispatch notifications to all enabled platforms for an event.
 *
 * When platforms is given (a list or a set), only those platforms are sent to,
 * even if other platforms are enabled in the config.
 *
 * Runs all sends in parallel with an overall timeout.
 * Individual failures don't block other platforms.
 */
export async function dispatchNotifications(
  config: NotificationConfig,
  event: NotificationEvent,
  payload: NotificationPayload,
  platformMessages?: Map<NotificationPlatform, string>,
  /** When given, only these platforms are sent to; omitted means every configured platform. */
  platforms?: readonly NotificationPlatform[] | ReadonlySet<NotificationPlatform>,
): Promise<DispatchResult> {
  const sends = new Map<NotificationPlatform, Promise<NotificationResult>>();
  const allowed = (platform: NotificationPlatform): boolean =>
    !platforms ||
    (platforms instanceof Set ? platforms.has(platform) : (platforms as readonly NotificationPlatform[]).includes(platform));

  /** Get payload for a platform, using per-platform message if available. */
  const payloadFor = (platform: NotificationPlatform): NotificationPayload =>
    platformMessages?.has(platform)
      ? { ...payload, message: platformMessages.get(platform)! }
      : payload;

  // Discord
  const discordConfig = getEffectivePlatformConfig<DiscordNotificationConfig>(
    "discord",
    config,
    event,
  );
  if (discordConfig?.enabled && allowed("discord")) {
    sends.set("discord", sendDiscord(discordConfig, payloadFor("discord")));
  }

  // Telegram
  const telegramConfig = getEffectivePlatformConfig<TelegramNotificationConfig>(
    "telegram",
    config,
    event,
  );
  if (telegramConfig?.enabled && allowed("telegram")) {
    sends.set("telegram", sendTelegram(telegramConfig, payloadFor("telegram")));
  }

  // Slack
  const slackConfig = getEffectivePlatformConfig<SlackNotificationConfig>(
    "slack",
    config,
    event,
  );
  if (slackConfig?.enabled && allowed("slack")) {
    sends.set("slack", sendSlack(slackConfig, payloadFor("slack")));
  }

  // Webhook
  const webhookConfig = getEffectivePlatformConfig<WebhookNotificationConfig>(
    "webhook",
    config,
    event,
  );
  if (webhookConfig?.enabled && allowed("webhook")) {
    sends.set("webhook", sendWebhook(webhookConfig, payloadFor("webhook")));
  }

  // Discord Bot
  const discordBotConfig =
    getEffectivePlatformConfig<DiscordBotNotificationConfig>(
      "discord-bot",
      config,
      event,
    );
  if (discordBotConfig?.enabled && allowed("discord-bot")) {
    sends.set("discord-bot", sendDiscordBot(discordBotConfig, payloadFor("discord-bot")));
  }

  // Slack Bot
  const slackBotConfig =
    getEffectivePlatformConfig<SlackBotNotificationConfig>(
      "slack-bot",
      config,
      event,
    );
  if (slackBotConfig?.enabled && allowed("slack-bot")) {
    sends.set("slack-bot", sendSlackBot(slackBotConfig, payloadFor("slack-bot")));
  }

  // Feishu / Lark
  const feishuConfig = getEffectivePlatformConfig<FeishuNotificationConfig>(
    "feishu",
    config,
    event,
  );
  if (feishuConfig?.enabled && allowed("feishu")) {
    sends.set("feishu", sendFeishu(feishuConfig, payloadFor("feishu")));
  }

  // Chat adapters (platforms/): each one whose OMC_<ID>=1 switch is set and that the caller's platforms list names sends
  // the payload, unless its handoff gate holds it (the screen is unlocked) or the event has notifications off.
  const eventOff = config.events?.[event]?.enabled === false;
  const presence = cachedPresenceSensor(defaultPresenceSensor);
  for (const adapter of platformAdapters()) {
    if (eventOff || !allowed(adapter.id) || !isAdapterActivated(adapter.id) || !handoffAllows(adapter.id, presence)) continue;
    sends.set(adapter.id, adapter.send(redactedPayload(payloadFor(adapter.id))));
  }

  if (sends.size === 0) {
    return { event, results: [], anySuccess: false };
  }

  // Each send settles into the slot of its platform. At the deadline the settled results are kept, and only the
  // platforms still pending get a "Dispatch timeout" result, so one hanging adapter cannot erase the others.
  const settled = new Map<NotificationPlatform, NotificationResult>();
  const tracked = [...sends].map(([platform, send]) =>
    send.then(
      (result) => {
        settled.set(platform, result);
      },
      (error: unknown) => {
        settled.set(platform, { platform, success: false, error: String(error) });
      },
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tracked),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => resolve(), DISPATCH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  const results = [...sends.keys()].map((platform) => settled.get(platform) ?? dispatchTimeout(platform));
  return {
    event,
    results,
    anySuccess: results.some((r) => r.success),
  };
}
