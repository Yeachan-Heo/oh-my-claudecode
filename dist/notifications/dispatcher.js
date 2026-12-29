/**
 * Notification Dispatcher
 *
 * Sends notifications to configured platforms (Discord, Telegram, Slack, webhook).
 * All sends are non-blocking with timeouts. Failures are swallowed to avoid
 * blocking hooks.
 */
import { randomUUID } from "node:crypto";
import { request as httpsRequest } from "https";
import { chatSessionsEnabled, taskSourceLabel } from "./chat-tasks.js";
import { connect as netConnect } from "net";
import { connect as tlsConnect } from "tls";
import { createReadStream, statSync } from "fs";
import { randomBytes } from "crypto";
import { basename } from "path";
import { redactTokens } from "./redact.js";
import { parseMentionAllowedMentions, validateMention, validateSlackMention, validateSlackChannel, validateSlackUsername, } from "./config.js";
import { FeishuApiError, getTenantToken, invalidateTenantToken, sendText as sendFeishuText, } from "./feishu.js";
import { cachedPresenceSensor, defaultPresenceSensor, handoffAllows } from "./platforms/handoff.js";
import { channelMediaEnabled } from "./inbound-media.js";
import { chunkBlock } from "./progress-draft.js";
import { isAdapterActivated, platformAdapters } from "./platforms/registry.js";
import { sendApprovalCard } from "./lark-cards.js";
import { larkProviderEnabled } from "./lark-profiles.js";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import { deliverySessionIds, drainAfterSuccess, isAcceptedWebhookUrl, maskedQueueBody, outboxEnabled, postDelivery, queueDelivery, resolveSecret, } from "./outbox.js";
import { renderBodyTemplate } from "./template-engine.js";
/** Per-request timeout for individual platform sends */
const SEND_TIMEOUT_MS = 10_000;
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
function firstEnvValue(names) {
    for (const name of names) {
        const value = process.env[name]?.trim();
        if (value)
            return value;
    }
    return undefined;
}
function normalizeNoProxyEntry(entry) {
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
        if (!url.port && !hasExplicitPort)
            return url.hostname.toLowerCase();
        const port = url.port || (url.protocol === "https:" ? "443" : "80");
        return `${url.hostname.toLowerCase()}:${port}`;
    }
    catch {
        return entry;
    }
}
function shouldBypassProxy(hostname, port) {
    const noProxy = firstEnvValue(["NO_PROXY", "no_proxy"]);
    if (!noProxy)
        return false;
    const host = hostname.toLowerCase();
    return noProxy.split(",").some((rawEntry) => {
        const entry = rawEntry.trim().toLowerCase();
        if (!entry)
            return false;
        if (entry === "*")
            return true;
        const normalizedEntry = normalizeNoProxyEntry(entry);
        const match = /^(.*?)(?::(\d+))?$/.exec(normalizedEntry);
        if (!match || (match[2] && Number(match[2]) !== port))
            return false;
        const entryHost = match[1].startsWith(".") ? match[1].slice(1) : match[1];
        return host === entryHost || host.endsWith(`.${entryHost}`);
    });
}
function getTelegramProxyUrl() {
    if (shouldBypassProxy(TELEGRAM_API_HOST, TELEGRAM_API_PORT))
        return undefined;
    const proxy = firstEnvValue([
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
    ]);
    if (!proxy)
        return undefined;
    try {
        return new URL(proxy);
    }
    catch {
        return undefined;
    }
}
/** Decodes a proxy URL credential; a bare '%' that is not an escape is kept as typed. */
function decodeProxyCredential(value) {
    try {
        return decodeURIComponent(value);
    }
    catch {
        return value;
    }
}
function createTelegramProxyConnection(proxyUrl, timeoutMs = SEND_TIMEOUT_MS) {
    return ((_options, callback) => {
        // URL.hostname keeps the brackets of an IPv6 literal; the socket needs them without.
        const proxyHost = proxyUrl.hostname.replace(/^\[(.*)\]$/, "$1");
        const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === "https:" ? 443 : 80));
        const connectSocket = proxyUrl.protocol === "https:"
            ? tlsConnect({
                host: proxyHost,
                port: proxyPort,
                servername: proxyHost.includes(":") ? undefined : proxyHost,
            })
            : netConnect({ host: proxyHost, port: proxyPort });
        let tlsSocket;
        let settled = false;
        const handshakeTimer = setTimeout(() => {
            fail(new Error("Proxy CONNECT timeout"));
        }, timeoutMs);
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(handshakeTimer);
            connectSocket.destroy();
            tlsSocket?.destroy();
            callback(error);
        };
        connectSocket.once("error", fail);
        connectSocket.once(proxyUrl.protocol === "https:" ? "secureConnect" : "connect", () => {
            const auth = proxyUrl.username || proxyUrl.password
                ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeProxyCredential(proxyUrl.username)}:${decodeProxyCredential(proxyUrl.password)}`).toString("base64")}\r\n`
                : "";
            connectSocket.write(`CONNECT ${TELEGRAM_API_HOST}:${TELEGRAM_API_PORT} HTTP/1.1\r\n` +
                `Host: ${TELEGRAM_API_HOST}:${TELEGRAM_API_PORT}\r\n` +
                auth +
                "Connection: close\r\n\r\n");
        });
        let response = Buffer.alloc(0);
        connectSocket.on("data", (chunk) => {
            response = Buffer.concat([response, chunk]);
            const headerEnd = response.indexOf("\r\n\r\n");
            if (headerEnd === -1)
                return;
            const statusLine = response.toString("ascii", 0, headerEnd).split("\r\n")[0] || "";
            const status = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine)?.[1];
            if (!status || !status.startsWith("2")) {
                fail(new Error(`Proxy CONNECT failed: ${status || "unknown"}`));
                return;
            }
            connectSocket.removeAllListeners("data");
            connectSocket.removeListener("error", fail);
            tlsSocket = tlsConnect({ socket: connectSocket, servername: TELEGRAM_API_HOST }, () => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(handshakeTimer);
                callback(null, tlsSocket);
            });
            tlsSocket.once("error", fail);
        });
        return undefined;
    });
}
/**
 * Request options for a JSON POST to a Telegram Bot API path: IPv4, the send timeout and the configured proxy.
 * Used by sendTelegram and by the channel stream transport (channel-transports.ts).
 */
export function telegramApiRequestOptions(path, bodyLength, contentType = "application/json", timeoutMs = SEND_TIMEOUT_MS) {
    const options = {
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
function telegramRequestOptions(bodyLength, botToken, timeoutMs = SEND_TIMEOUT_MS, method = "sendMessage", contentType = "application/json") {
    return telegramApiRequestOptions(`/bot${botToken}/${method}`, bodyLength, contentType, timeoutMs);
}
/** Normalized Discord tags as the legacy stop callback sends them: `role:ID` becomes `<@&ID>`, a bare numeric id `<@ID>`. */
export function normalizeDiscordTagList(tagList) {
    return (tagList ?? []).map((tag) => tag.trim()).filter(Boolean).map((tag) => {
        if (tag === "@here" || tag === "@everyone")
            return tag;
        const roleMatch = tag.match(/^role:(\d+)$/);
        if (roleMatch)
            return `<@&${roleMatch[1]}>`;
        return /^\d+$/.test(tag) ? `<@${tag}>` : tag;
    });
}
/** Telegram tags as the legacy stop callback sends them: each with a leading `@`. */
export function normalizeTelegramTagList(tagList) {
    return (tagList ?? []).map((tag) => tag.trim()).filter(Boolean).map((tag) => (tag.startsWith("@") ? tag : `@${tag}`));
}
/** Puts the tags on their own line above the message, as the legacy stop callback does. */
export function prefixMessageWithTags(message, tags) {
    return tags.length === 0 ? message : `${tags.join(" ")}\n${message}`;
}
/** Discord allowed_mentions extended by what the tags ping: @here and @everyone through parse, `<@ID>` users, `<@&ID>` roles. */
function addTagMentions(allowed, tags) {
    if (tags.length === 0)
        return allowed;
    const ids = (pattern) => tags.flatMap((tag) => {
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
function composeDiscordContent(message, rawMention) {
    // Re-validate here: callers may pass a mention that never went through config.ts.
    const mention = validateMention(rawMention);
    const mentionParsed = parseMentionAllowedMentions(mention);
    const allowed_mentions = {
        parse: [], // disable implicit @everyone/@here
        users: mentionParsed.users,
        roles: mentionParsed.roles,
    };
    let content;
    if (mention) {
        const prefix = `${mention}\n`;
        const maxBody = DISCORD_MAX_CONTENT_LENGTH - prefix.length;
        const body = message.length > maxBody
            ? message.slice(0, maxBody - 1) + "\u2026"
            : message;
        content = `${prefix}${body}`;
    }
    else {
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
function validateDiscordUrl(webhookUrl) {
    try {
        const url = new URL(webhookUrl);
        const allowedHosts = ["discord.com", "discordapp.com"];
        if (!allowedHosts.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
            return false;
        }
        return url.protocol === "https:";
    }
    catch {
        return false;
    }
}
/**
 * Validate Telegram bot token format (digits:alphanumeric).
 */
function validateTelegramToken(token) {
    return /^[0-9]+:[A-Za-z0-9_-]+$/.test(token);
}
/**
 * Validate Slack webhook URL.
 * Must be HTTPS from hooks.slack.com.
 */
function validateSlackUrl(webhookUrl) {
    try {
        const url = new URL(webhookUrl);
        return (url.protocol === "https:" &&
            (url.hostname === "hooks.slack.com" ||
                url.hostname.endsWith(".hooks.slack.com")));
    }
    catch {
        return false;
    }
}
/**
 * Validate generic webhook URL. Must be HTTPS, or plain http to a loopback
 * literal when OMC_NOTIFY_OUTBOX=1.
 */
function validateWebhookUrl(url) {
    return isAcceptedWebhookUrl(url);
}
/**
 * Send notification via Discord webhook.
 */
export async function sendDiscord(config, payload) {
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
        const { content, allowed_mentions } = composeDiscordContent(prefixMessageWithTags(redactTokens(payload.message, { tokenShapedAuthorization: true }), tags), config.mention);
        const body = { content, allowed_mentions: addTagMentions(allowed_mentions, tags) };
        if (config.username) {
            body.username = config.username;
        }
        const response = await fetch(config.webhookUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) {
            return {
                platform: "discord",
                success: false,
                error: `HTTP ${response.status}`,
            };
        }
        return { platform: "discord", success: true };
    }
    catch (error) {
        return {
            platform: "discord",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
let taskLabelWarned = false;
/**
 * Puts the task name in front of a result when the sender has several named tasks in that chat (OMC_CHAT_SESSIONS=1).
 * A chat task file that cannot be read costs the label, never the result: the message is sent without it.
 */
function withTaskLabel(message, channel, chatId, paneId, format = (label) => label) {
    if (!chatSessionsEnabled() || chatId === undefined)
        return message;
    let label;
    try {
        label = taskSourceLabel(channel, chatId, paneId);
    }
    catch (error) {
        if (!taskLabelWarned) {
            taskLabelWarned = true;
            console.warn(`[notifications] chat task labels are left off: the chat task file cannot be read (${String(error)})`);
        }
        return message;
    }
    return `${format(label)}${message}`;
}
/**
 * Escapes a task label for the Telegram parse mode in use. Legacy Markdown (the default) reads an unpaired _, *, ` or [ as the
 * start of an entity, and Telegram then refuses the whole message with HTTP 400. HTML needs no escape for these labels.
 */
function escapeTelegramLabel(label, parseMode) {
    return parseMode === "HTML" ? label : label.replace(/[_*`[]/g, "\\$&");
}
/**
 * Send notification via Discord Bot API (token + channel ID). Bot token and channel ID should be resolved in config layer.
 * With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each with the mention; without it the text is cut
 * to one message, as before.
 */
export async function sendDiscordBot(config, payload) {
    if (!channelMediaEnabled())
        return sendDiscordBotText(config, payload);
    const overhead = config.mention ? config.mention.length + 1 : 0;
    return sendChunks("discord-bot", chunkBlock(payload.message, DISCORD_MAX_CONTENT_LENGTH - overhead), (text) => sendDiscordBotText(config, { ...payload, message: text }));
}
async function sendDiscordBotText(config, payload) {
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
        const { content, allowed_mentions } = composeDiscordContent(withTaskLabel(redactTokens(payload.message, { tokenShapedAuthorization: true }), "discord-bot", channelId, payload.tmuxPaneId), config.mention);
        const url = `https://discord.com/api/v10/channels/${channelId}/messages`;
        const response = await fetch(url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bot ${botToken}`,
            },
            body: JSON.stringify({ content, allowed_mentions }),
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) {
            return {
                platform: "discord-bot",
                success: false,
                error: `HTTP ${response.status}`,
            };
        }
        // NEW: Parse response to extract message ID
        let messageId;
        try {
            const data = (await response.json());
            messageId = data?.id;
        }
        catch {
            // Non-fatal: message was sent, we just can't track it
        }
        return { platform: "discord-bot", success: true, messageId };
    }
    catch (error) {
        return {
            platform: "discord-bot",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
// One sendMessage call. The answer carries the HTTP status and Telegram's error description, for the caller to decide on a retry.
function postTelegram(botToken, message, timeoutMs = SEND_TIMEOUT_MS) {
    const body = JSON.stringify(message);
    return new Promise((resolve) => {
        const req = httpsRequest(telegramRequestOptions(Buffer.byteLength(body), botToken, timeoutMs), (res) => {
            // Collect response chunks to parse message_id
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf-8");
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    // Parse response to extract message_id
                    let messageId;
                    try {
                        const parsed = JSON.parse(text);
                        if (parsed?.result?.message_id !== undefined) {
                            messageId = String(parsed.result.message_id);
                        }
                    }
                    catch {
                        // Non-fatal: message was sent, we just can't track it
                    }
                    resolve({ result: { platform: "telegram", success: true, messageId } });
                }
                else {
                    let description;
                    try {
                        const parsed = JSON.parse(text);
                        if (typeof parsed?.description === "string")
                            description = parsed.description;
                    }
                    catch {
                        // Non-JSON error body: no description
                    }
                    resolve({
                        result: { platform: "telegram", success: false, error: `HTTP ${res.statusCode}` },
                        status: res.statusCode,
                        description,
                    });
                }
            });
        });
        req.on("error", (e) => {
            resolve({ result: { platform: "telegram", success: false, error: e.message } });
        });
        req.on("timeout", () => {
            req.destroy();
            resolve({
                result: { platform: "telegram", success: false, error: "Request timeout" },
            });
        });
        req.write(body);
        req.end();
    });
}
/** Waits for `pending` for at most `ms`. Resolves undefined when the time runs out first; the late result is dropped. */
function withinBudget(pending, ms) {
    let timer;
    const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
    });
    return Promise.race([pending, expired]).finally(() => clearTimeout(timer));
}
/**
 * Sends the parts of one text in order and stops at the first failure. The result lists the id of every part that went
 * out, also when a later part failed, so each one can be registered for reply correlation. The parts share one
 * CHUNK_SERIES_BUDGET_MS, so the series ends before the dispatch deadline.
 */
async function sendChunks(platform, chunks, send) {
    const deadline = Date.now() + CHUNK_SERIES_BUDGET_MS;
    const messageIds = [];
    for (const text of chunks) {
        const remaining = deadline - Date.now();
        const sent = remaining > 0 ? await withinBudget(send(text), remaining) : undefined;
        if (sent?.success) {
            if (sent.messageId)
                messageIds.push(sent.messageId);
            continue;
        }
        return {
            platform,
            success: false,
            error: sent?.error ?? "Chunk series timeout",
            messageId: messageIds[messageIds.length - 1],
            messageIds,
        };
    }
    return { platform, success: true, messageId: messageIds[messageIds.length - 1], messageIds };
}
/** The message ids that reply correlation registers for a result: every part of a split message, also a partial one. */
export function replyMessageIds(result) {
    if (result.messageIds !== undefined)
        return result.messageIds;
    return result.success && result.messageId ? [result.messageId] : [];
}
/**
 * Send notification via Telegram bot API. With OMC_CHANNEL_MEDIA=1 a text longer than one message goes out in
 * several messages, cut at line ends; without it the text goes out whole, as before.
 */
export async function sendTelegram(config, payload, options = {}) {
    if (!channelMediaEnabled())
        return sendTelegramText(config, payload, options.replyMarkup);
    const chunks = chunkBlock(payload.message, TELEGRAM_MAX_TEXT_LENGTH);
    let sent = 0;
    // Buttons go once, under the last part of a split message.
    return sendChunks("telegram", chunks, (text) => sendTelegramText(config, { ...payload, message: text }, ++sent === chunks.length ? options.replyMarkup : undefined));
}
/**
 * One Telegram text message. Uses native https module with IPv4 to avoid fetch/undici IPv6 connectivity issues.
 */
async function sendTelegramText(config, payload, replyMarkup) {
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
        const tags = payload.event === "session-end" ? normalizeTelegramTagList(config.tagList) : [];
        // The task label is escaped for the parse mode that sends it; the plain-text retry below sends it unescaped.
        const textFor = (mode) => prefixMessageWithTags(withTaskLabel(redactTokens(payload.message, { tokenShapedAuthorization: true }), "telegram", config.chatId, payload.tmuxPaneId, (label) => mode === undefined ? label : escapeTelegramLabel(label, mode)), tags);
        const markup = replyMarkup ? { reply_markup: replyMarkup } : {};
        const message = { chat_id: config.chatId, text: textFor(parseMode), ...markup };
        // Both attempts share one SEND_TIMEOUT_MS budget, so a Markdown refusal followed by a plain-text retry cannot outlive
        // the overall dispatch deadline and discard deliveries that already succeeded on other platforms.
        const deadline = Date.now() + SEND_TIMEOUT_MS;
        const sendWithinDeadline = (body) => {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                return Promise.resolve({ result: { platform: "telegram", success: false, error: "Request timeout" } });
            }
            return postTelegram(config.botToken, body, remaining);
        };
        let sent = await sendWithinDeadline({ ...message, parse_mode: parseMode });
        // Telegram refuses Markdown it cannot parse (an unpaired _, * or backtick) with HTTP 400. The same text is then sent once
        // as plain text, so the user still gets the message.
        if (sent.status === 400 && /can't parse entities/i.test(sent.description ?? "")) {
            sent = await sendWithinDeadline({ chat_id: config.chatId, text: textFor(undefined), ...markup });
        }
        return sent.result;
    }
    catch (error) {
        return {
            platform: "telegram",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
/** Largest file the Bot API accepts through sendDocument. */
const TELEGRAM_MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
/**
 * Send a file to a Telegram chat with sendDocument. Error texts never contain the bot token.
 */
export async function sendTelegramDocument(config, input) {
    return uploadTelegramFile(config, {
        method: "sendDocument",
        fileField: "document",
        filePath: input.filePath,
        fileName: input.fileName,
        fields: [
            ...(input.caption ? [["caption", input.caption]] : []),
            ...(input.replyTo ? [["reply_to_message_id", input.replyTo]] : []),
        ],
    });
}
const TELEGRAM_UPLOAD_METHOD = {
    document: "sendDocument",
    photo: "sendPhoto",
    video: "sendVideo",
    voice: "sendVoice",
};
/**
 * Send a file to a Telegram chat as the kind it names. The caller checks that the bytes fit the kind. Error texts
 * never contain the bot token.
 */
export async function sendTelegramFile(config, input) {
    return uploadTelegramFile(config, {
        method: TELEGRAM_UPLOAD_METHOD[input.kind],
        fileField: input.kind,
        filePath: input.filePath,
        fileName: input.fileName,
        fields: input.caption ? [["caption", input.caption]] : [],
    });
}
/**
 * Streams a file to a Telegram method as multipart/form-data, so it is never held in memory. Each refusal
 * (configuration, token, not a regular file, over the Bot API limit) sends no request.
 */
async function uploadTelegramFile(config, upload) {
    const fail = (error) => ({
        platform: "telegram",
        success: false,
        error: config.botToken ? error.split(config.botToken).join("****") : error,
    });
    if (!config.enabled || !config.botToken || !config.chatId) {
        return { platform: "telegram", success: false, error: "Not configured" };
    }
    if (!validateTelegramToken(config.botToken)) {
        return { platform: "telegram", success: false, error: "Invalid bot token format" };
    }
    let size;
    try {
        const stats = statSync(upload.filePath);
        if (!stats.isFile())
            return fail("Not a regular file");
        if (stats.size > TELEGRAM_MAX_DOCUMENT_BYTES)
            return fail("File is larger than 50 MiB");
        size = stats.size;
    }
    catch (error) {
        const code = error.code ?? "unknown";
        return fail(`Cannot read file (${code})`);
    }
    const boundary = `omc${randomBytes(16).toString("hex")}`;
    const safeName = upload.fileName.replace(/["\r\n]/g, "_");
    const fieldPart = (name, value) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
    const head = Buffer.from(fieldPart("chat_id", config.chatId) +
        upload.fields.map(([name, value]) => fieldPart(name, value)).join("") +
        `--${boundary}\r\nContent-Disposition: form-data; name="${upload.fileField}"; filename="${safeName}"\r\n` +
        "Content-Type: application/octet-stream\r\n\r\n", "utf-8");
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf-8");
    return new Promise((resolve) => {
        let settled = false;
        let fileSent = false;
        const req = httpsRequest(telegramRequestOptions(head.length + size + tail.length, config.botToken, SEND_TIMEOUT_MS, upload.method, `multipart/form-data; boundary=${boundary}`), (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => {
                const text = Buffer.concat(chunks).toString("utf-8");
                if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                    let messageId;
                    try {
                        const body = JSON.parse(text);
                        if (body?.result?.message_id !== undefined)
                            messageId = String(body.result.message_id);
                    }
                    catch {
                        // Non-fatal: the file was sent, only the message id is lost
                    }
                    finish({ platform: "telegram", success: true, messageId });
                    return;
                }
                let description;
                try {
                    const body = JSON.parse(text);
                    if (typeof body?.description === "string")
                        description = body.description;
                }
                catch {
                    // Keep the status line only
                }
                finish(fail(`HTTP ${res.statusCode}${description ? `: ${description}` : ""}`));
            });
        });
        // Every path that ends the upload stops the file read too, so a failed request does not leave the file open.
        // `end` is the last byte, inclusive. An empty file has none: end 0 reads at most one byte, and the size check catches it.
        const fileStream = createReadStream(upload.filePath, { start: 0, end: Math.max(size - 1, 0) });
        let readBytes = 0;
        fileStream.on("data", (chunk) => {
            readBytes += Buffer.byteLength(chunk);
        });
        function finish(result) {
            if (settled)
                return;
            settled = true;
            fileStream.destroy();
            if (!fileSent)
                req.destroy();
            resolve(result);
        }
        req.on("error", (e) => {
            finish(fail(e.message));
        });
        req.on("timeout", () => {
            req.destroy();
            finish(fail("Request timeout"));
        });
        // A response that ends before its body is complete never emits end: resolve on the abort instead.
        const onResponseAborted = () => {
            req.destroy();
            finish(fail("Response aborted"));
        };
        req.on("response", (res) => {
            res.on("aborted", onResponseAborted);
            res.on("error", onResponseAborted);
            res.on("close", () => {
                if (!res.complete)
                    onResponseAborted();
            });
        });
        fileStream.on("error", (e) => {
            req.destroy();
            finish(fail(`Cannot read file (${e.code ?? "unknown"})`));
        });
        fileStream.on("end", () => {
            if (settled)
                return;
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
/** Send an OGG/Opus file to a Telegram chat with sendVoice (a voice note). Error texts never contain the bot token. */
export async function sendTelegramVoice(config, input) {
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
function composeSlackText(message, mention) {
    const validatedMention = validateSlackMention(mention);
    if (validatedMention) {
        return `${validatedMention}\n${message}`;
    }
    return message;
}
/**
 * Send notification via Slack incoming webhook.
 */
export async function sendSlack(config, payload) {
    if (!config.enabled || !config.webhookUrl) {
        return { platform: "slack", success: false, error: "Not configured" };
    }
    if (!validateSlackUrl(config.webhookUrl)) {
        return { platform: "slack", success: false, error: "Invalid webhook URL" };
    }
    try {
        const text = composeSlackText(redactTokens(payload.message, { tokenShapedAuthorization: true }), config.mention);
        const body = { text };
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
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) {
            return {
                platform: "slack",
                success: false,
                error: `HTTP ${response.status}`,
            };
        }
        return { platform: "slack", success: true };
    }
    catch (error) {
        return {
            platform: "slack",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
/**
 * Send notification via Slack Bot Web API (chat.postMessage). Returns message timestamp (ts) as messageId for reply
 * correlation. With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each
 * with the mention, of at most `textChunkLimit` characters (default 8000); without it the text goes out whole, as before.
 */
export async function sendSlackBot(config, payload) {
    if (!channelMediaEnabled())
        return sendSlackBotText(config, payload);
    const limit = Math.max(1000, config.textChunkLimit ?? SLACK_DEFAULT_TEXT_CHUNK_LIMIT);
    const overhead = composeSlackText("", config.mention).length;
    return sendChunks("slack-bot", chunkBlock(payload.message, limit - overhead), (text) => sendSlackBotText(config, { ...payload, message: text }));
}
async function sendSlackBotText(config, payload) {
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
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        });
        if (!response.ok) {
            return {
                platform: "slack-bot",
                success: false,
                error: `HTTP ${response.status}`,
            };
        }
        const data = await response.json();
        if (!data.ok) {
            return {
                platform: "slack-bot",
                success: false,
                error: data.error || "Slack API error",
            };
        }
        return { platform: "slack-bot", success: true, messageId: data.ts };
    }
    catch (error) {
        return {
            platform: "slack-bot",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
/**
 * Send notification to a Feishu or Lark group chat (IM API, text message).
 * Returns the new message ID for reply correlation. Failures are not retried.
 */
export async function sendFeishu(config, payload) {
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
                summary: payload.message,
                mention: config.mention,
                nowMs: Date.now(),
            });
            return { platform: "feishu", success: true, messageId };
        }
        const text = config.mention
            ? `${config.mention} ${redactTokens(payload.message, { tokenShapedAuthorization: true })}`
            : redactTokens(payload.message, { tokenShapedAuthorization: true });
        const messageId = await sendFeishuText({ domain, chatId, text, token });
        return { platform: "feishu", success: true, messageId };
    }
    catch (error) {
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
export async function sendWebhook(config, payload) {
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
    let secret;
    if (outbox && config.secretEnv) {
        secret = resolveSecret(config.secretEnv);
        if (secret === undefined) {
            return { platform: "webhook", success: false, error: "Signing secret is not set" };
        }
    }
    const requestId = randomUUID();
    const createdAt = new Date().toISOString();
    const body = template === undefined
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
            ask_user_question_prompts: payload.askUserQuestionPrompts &&
                JSON.parse(JSON.stringify(payload.askUserQuestionPrompts), (_key, value) => typeof value === "string" ? redactTokens(value, { tokenShapedAuthorization: true }) : value),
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
            if (outbox && shouldQueueWebhookStatus(response.status)) {
                queueWebhook(requestId, config, body, createdAt, payload.sessionId);
            }
            return {
                platform: "webhook",
                success: false,
                error: `HTTP ${response.status}`,
            };
        }
        if (outbox)
            drainAfterSuccess();
        return { platform: "webhook", success: true };
    }
    catch (error) {
        if (outbox)
            queueWebhook(requestId, config, body, createdAt, payload.sessionId);
        return {
            platform: "webhook",
            success: false,
            error: error instanceof Error ? error.message : "Unknown error",
        };
    }
}
/** Failures worth a later retry: 401, 403, 408, 429 and 5xx. Other 4xx answers would fail again. */
function shouldQueueWebhookStatus(status) {
    return status === 401 || status === 403 || status === 408 || status === 429 || status >= 500;
}
function queueWebhook(requestId, config, body, createdAt, sessionId) {
    if (config.retry === false)
        return;
    // Custom headers may carry credentials, so the queue never stores them (see outbox.ts). A
    // delivery queued without them would be refused on every try and expire silently.
    if (config.headers !== undefined && Object.keys(config.headers).length > 0)
        return;
    const queued = maskedQueueBody(body);
    if (queued === undefined)
        return;
    queueDelivery(requestId, {
        kind: "notify",
        url: config.url,
        method: config.method === "PUT" ? "PUT" : "POST",
        secretEnv: config.secretEnv ?? null,
        // The payload's session: a body template may leave session_id out of the body.
        sessionIds: deliverySessionIds(sessionId),
        createdAt,
        ...(config.bodyTemplate !== undefined && { exactBody: true }),
        body: queued,
    });
}
/**
 * Get the effective platform config for an event.
 * Event-level config overrides top-level defaults.
 */
export function getEffectivePlatformConfig(platform, config, event) {
    const topLevel = config[platform];
    const eventConfig = config.events?.[event];
    const eventPlatform = eventConfig?.[platform];
    // Event-level override merged with top-level defaults.
    // This ensures fields like `mention` are inherited from top-level
    // when the event-level config omits them.
    if (eventPlatform &&
        typeof eventPlatform === "object" &&
        "enabled" in eventPlatform) {
        if (topLevel && typeof topLevel === "object") {
            return { ...topLevel, ...eventPlatform };
        }
        return eventPlatform;
    }
    // Top-level default
    return topLevel;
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
export async function dispatchNotifications(config, event, payload, platformMessages, 
/** When given, only these platforms are sent to; omitted means every configured platform. */
platforms) {
    const sends = new Map();
    const allowed = (platform) => !platforms ||
        (platforms instanceof Set ? platforms.has(platform) : platforms.includes(platform));
    /** Get payload for a platform, using per-platform message if available. */
    const payloadFor = (platform) => platformMessages?.has(platform)
        ? { ...payload, message: platformMessages.get(platform) }
        : payload;
    // Discord
    const discordConfig = getEffectivePlatformConfig("discord", config, event);
    if (discordConfig?.enabled && allowed("discord")) {
        sends.set("discord", sendDiscord(discordConfig, payloadFor("discord")));
    }
    // Telegram
    const telegramConfig = getEffectivePlatformConfig("telegram", config, event);
    if (telegramConfig?.enabled && allowed("telegram")) {
        sends.set("telegram", sendTelegram(telegramConfig, payloadFor("telegram")));
    }
    // Slack
    const slackConfig = getEffectivePlatformConfig("slack", config, event);
    if (slackConfig?.enabled && allowed("slack")) {
        sends.set("slack", sendSlack(slackConfig, payloadFor("slack")));
    }
    // Webhook
    const webhookConfig = getEffectivePlatformConfig("webhook", config, event);
    if (webhookConfig?.enabled && allowed("webhook")) {
        sends.set("webhook", sendWebhook(webhookConfig, payloadFor("webhook")));
    }
    // Discord Bot
    const discordBotConfig = getEffectivePlatformConfig("discord-bot", config, event);
    if (discordBotConfig?.enabled && allowed("discord-bot")) {
        sends.set("discord-bot", sendDiscordBot(discordBotConfig, payloadFor("discord-bot")));
    }
    // Slack Bot
    const slackBotConfig = getEffectivePlatformConfig("slack-bot", config, event);
    if (slackBotConfig?.enabled && allowed("slack-bot")) {
        sends.set("slack-bot", sendSlackBot(slackBotConfig, payloadFor("slack-bot")));
    }
    // Feishu / Lark
    const feishuConfig = getEffectivePlatformConfig("feishu", config, event);
    if (feishuConfig?.enabled && allowed("feishu")) {
        sends.set("feishu", sendFeishu(feishuConfig, payloadFor("feishu")));
    }
    // Chat adapters (platforms/): each one whose OMC_<ID>=1 switch is set and that the caller's platforms list names sends
    // the payload, unless its handoff gate holds it (the screen is unlocked) or the event has notifications off.
    const eventOff = config.events?.[event]?.enabled === false;
    const presence = cachedPresenceSensor(defaultPresenceSensor);
    for (const adapter of platformAdapters()) {
        if (eventOff || !allowed(adapter.id) || !isAdapterActivated(adapter.id) || !handoffAllows(adapter.id, presence))
            continue;
        sends.set(adapter.id, adapter.send(payloadFor(adapter.id)));
    }
    if (sends.size === 0) {
        return { event, results: [], anySuccess: false };
    }
    // Each send settles into the slot of its platform. At the deadline the settled results are kept, and only the
    // platforms still pending get a "Dispatch timeout" result, so one hanging adapter cannot erase the others.
    const settled = new Map();
    const tracked = [...sends].map(([platform, send]) => send.then((result) => {
        settled.set(platform, result);
    }, (error) => {
        settled.set(platform, { platform, success: false, error: String(error) });
    }));
    let timer;
    try {
        await Promise.race([
            Promise.allSettled(tracked),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(), DISPATCH_TIMEOUT_MS);
            }),
        ]);
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
    const results = [...sends.keys()].map((platform) => settled.get(platform) ?? { platform, success: false, error: "Dispatch timeout" });
    return {
        event,
        results,
        anySuccess: results.some((r) => r.success),
    };
}
