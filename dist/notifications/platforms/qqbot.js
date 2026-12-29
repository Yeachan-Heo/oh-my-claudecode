/**
 * QQ Bot adapter over the official bot API. Settings: OMC_QQBOT_APP_ID, OMC_QQBOT_CLIENT_SECRET, OMC_QQBOT_HOME_CHANNEL
 * ("c2c:<user openid>" or "group:<group openid>"), and the API roots OMC_QQBOT_TOKEN_URL and OMC_QQBOT_API_BASE (the
 * production defaults are used when they are unset). Inbound: an access token is requested, the gateway URL is read,
 * and the gateway WebSocket is identified with the token and the C2C and group @-message intents; dispatched messages
 * are handed on, and the listener applies the sender gate (pairing for unknown senders). Outbound: a message to the home conversation through the v2 messages endpoints.
 */
import { openWebSocket } from "./ws-client.js";
const DEFAULT_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const DEFAULT_API_BASE = "https://api.sgroup.qq.com";
/** GROUP_AND_C2C_EVENT: C2C messages and group @-messages. */
const INTENT_GROUP_AND_C2C = 1 << 25;
const RETRY_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
const OP_DISPATCH = 0;
const OP_HEARTBEAT = 1;
const OP_IDENTIFY = 2;
const OP_HELLO = 10;
const OP_RECONNECT = 7;
const OP_INVALID_SESSION = 9;
export function qqBotSettings(env = process.env) {
    return {
        appId: env.OMC_QQBOT_APP_ID?.trim() || undefined,
        clientSecret: env.OMC_QQBOT_CLIENT_SECRET?.trim() || undefined,
        homeChannel: env.OMC_QQBOT_HOME_CHANNEL?.trim() || undefined,
        tokenUrl: env.OMC_QQBOT_TOKEN_URL?.trim() || DEFAULT_TOKEN_URL,
        apiBase: (env.OMC_QQBOT_API_BASE?.trim() || DEFAULT_API_BASE).replace(/\/+$/, ""),
    };
}
/** An access token, requested with the app id and secret and kept until shortly before it expires. */
export class QqBotToken {
    settings;
    fetchImpl;
    now;
    cached;
    constructor(settings, fetchImpl = fetch, now = Date.now) {
        this.settings = settings;
        this.fetchImpl = fetchImpl;
        this.now = now;
    }
    async get() {
        if (this.cached && this.now() < this.cached.expiresAt)
            return this.cached.value;
        const response = await this.fetchImpl(this.settings.tokenUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ appId: this.settings.appId, clientSecret: this.settings.clientSecret }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok)
            throw new Error(`QQ Bot token request failed: HTTP ${response.status}`);
        const body = (await response.json());
        if (typeof body.access_token !== "string")
            throw new Error("QQ Bot token response had no access_token");
        const lifetimeS = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in ?? 7200);
        this.cached = { value: body.access_token, expiresAt: this.now() + (lifetimeS - 300) * 1000 };
        return body.access_token;
    }
}
/** The inbound message of one dispatch frame, or null for any other event. */
export function qqBotInbound(frame) {
    if (frame.op !== OP_DISPATCH || typeof frame.d !== "object" || frame.d === null)
        return null;
    const data = frame.d;
    const messageId = typeof data.id === "string" ? data.id : "";
    const text = typeof data.content === "string" ? data.content.replace(/<@!?\d+>/g, "").trim() : "";
    if (messageId === "" || text === "")
        return null;
    if (frame.t === "C2C_MESSAGE_CREATE" && typeof data.author?.user_openid === "string") {
        const openid = data.author.user_openid;
        return { platform: "qqbot", chat: `c2c:${openid}`, senderId: openid, sender: openid, messageId, text };
    }
    if (frame.t === "GROUP_AT_MESSAGE_CREATE" && typeof data.group_openid === "string" && typeof data.author?.member_openid === "string") {
        const member = data.author.member_openid;
        return {
            platform: "qqbot",
            chat: `group:${data.group_openid}`,
            senderId: member,
            sender: member,
            messageId,
            text,
            group: true,
        };
    }
    return null;
}
/**
 * Runs one identified gateway session at a time. A reconnect request, an invalid session or a dropped socket ends the
 * session; the loop then asks for a new gateway after RETRY_MS.
 */
export async function runQqBotInbound(options) {
    const { settings, onMessage, signal, log } = options;
    const fetchImpl = options.fetchImpl ?? fetch;
    const token = new QqBotToken(settings, fetchImpl);
    while (!signal.aborted) {
        await new Promise((resolve) => {
            void (async () => {
                const accessToken = await token.get();
                const gateway = await fetchImpl(`${settings.apiBase}/gateway/bot`, {
                    headers: { Authorization: `QQBot ${accessToken}` },
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                });
                if (!gateway.ok)
                    throw new Error(`QQ Bot gateway request failed: HTTP ${gateway.status}`);
                const { url } = (await gateway.json());
                if (typeof url !== "string")
                    throw new Error("QQ Bot gateway response had no url");
                let sequence = null;
                let heartbeat;
                let client;
                const end = () => {
                    if (heartbeat)
                        clearInterval(heartbeat);
                    client?.close();
                    resolve();
                };
                await openWebSocket({
                    url,
                    connect: options.connect,
                    signal,
                    onOpen: (opened) => {
                        client = opened;
                    },
                    onMessage: (text) => {
                        let frame;
                        try {
                            frame = JSON.parse(text);
                        }
                        catch {
                            return;
                        }
                        if (typeof frame.s === "number")
                            sequence = frame.s;
                        if (frame.op === OP_HELLO) {
                            const interval = frame.d?.heartbeat_interval;
                            const every = typeof interval === "number" ? interval : 30000;
                            heartbeat = setInterval(() => client?.send(JSON.stringify({ op: OP_HEARTBEAT, d: sequence })), every);
                            client?.send(JSON.stringify({
                                op: OP_IDENTIFY,
                                d: {
                                    token: `QQBot ${accessToken}`,
                                    intents: INTENT_GROUP_AND_C2C,
                                    shard: [0, 1],
                                    properties: { $os: "linux", $browser: "omc", $device: "omc" },
                                },
                            }));
                            return;
                        }
                        if (frame.op === OP_RECONNECT || frame.op === OP_INVALID_SESSION) {
                            end();
                            return;
                        }
                        const message = qqBotInbound(frame);
                        if (message)
                            void onMessage(message);
                    },
                    onClose: end,
                });
            })().catch((error) => {
                log(`WARN: QQ Bot session failed: ${String(error)}`);
                resolve();
            });
        });
        if (signal.aborted)
            return;
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, RETRY_MS);
            signal.addEventListener("abort", () => {
                clearTimeout(timer);
                resolve();
            }, { once: true });
        });
    }
}
/**
 * The endpoint of a chat id, `c2c:<openid>` or `group:<openid>`, for one leaf: `messages` or `files`. Null for any other
 * chat id.
 */
export function qqChatPath(chat, leaf) {
    const separator = chat.indexOf(":");
    if (separator < 0)
        return null;
    const kind = chat.slice(0, separator);
    const id = chat.slice(separator + 1);
    if (id === "" || (kind !== "c2c" && kind !== "group"))
        return null;
    return kind === "c2c" ? `/v2/users/${encodeURIComponent(id)}/${leaf}` : `/v2/groups/${encodeURIComponent(id)}/${leaf}`;
}
/**
 * POSTs one JSON body to an API path with the bot's access token and returns the parsed response. Throws on a refused
 * request, so the caller decides what a failure means. `timeoutMs` bounds the whole request, body upload included.
 */
export async function postQqApi(settings, path, body, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS) {
    const accessToken = await new QqBotToken(settings, fetchImpl).get();
    const response = await fetchImpl(`${settings.apiBase}${path}`, {
        method: "POST",
        headers: { Authorization: `QQBot ${accessToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok)
        throw new Error(`HTTP ${response.status}`);
    return response.json().catch(() => null);
}
/** POSTs one JSON body to an API path. Errors are reported in the result, never thrown. */
async function postQqJson(settings, path, body, fetchImpl) {
    try {
        await postQqApi(settings, path, body, fetchImpl);
    }
    catch (error) {
        return { platform: "qqbot", success: false, error: `QQ Bot send failed: ${String(error)}` };
    }
    return { platform: "qqbot", success: true };
}
/** Sends the notification to the home conversation through the v2 messages endpoint. */
export async function sendQqBot(payload, env = process.env, fetchImpl = fetch) {
    const settings = qqBotSettings(env);
    if (!settings.appId || !settings.clientSecret || !settings.homeChannel) {
        return {
            platform: "qqbot",
            success: false,
            error: "OMC_QQBOT_APP_ID, OMC_QQBOT_CLIENT_SECRET and OMC_QQBOT_HOME_CHANNEL must be set",
        };
    }
    const path = qqChatPath(settings.homeChannel, "messages");
    if (path === null) {
        return { platform: "qqbot", success: false, error: "OMC_QQBOT_HOME_CHANNEL must be c2c:<openid> or group:<openid>" };
    }
    return postQqJson({ ...settings, appId: settings.appId, clientSecret: settings.clientSecret }, path, { content: payload.message, msg_type: 0 }, fetchImpl);
}
/**
 * The passive-reply fields of a message body: the inbound message id, and the sequence of the reply. One reply answers
 * one message here, so the sequence is always 1. Without a target the body starts a new message.
 */
export function qqReplyFields(replyTo) {
    return replyTo === undefined ? {} : { msg_id: replyTo.messageId, msg_seq: 1 };
}
/** Sends text to a conversation by its chat id (`c2c:<openid>` or `group:<openid>`). */
export async function sendQqBotChat(chat, text, env = process.env, fetchImpl = fetch, replyTo) {
    const settings = qqBotSettings(env);
    if (!settings.appId || !settings.clientSecret) {
        return { platform: "qqbot", success: false, error: "OMC_QQBOT_APP_ID and OMC_QQBOT_CLIENT_SECRET must be set" };
    }
    const path = qqChatPath(chat, "messages");
    if (path === null)
        return { platform: "qqbot", success: false, error: "chat must be c2c:<openid> or group:<openid>" };
    return postQqJson({ ...settings, appId: settings.appId, clientSecret: settings.clientSecret }, path, { content: text, msg_type: 0, ...qqReplyFields(replyTo) }, fetchImpl);
}
export const qqBotAdapter = {
    id: "qqbot",
    // QQ accepts active messages to a chat; a refused one is reported in the result and logged by the caller.
    canColdSend: true,
    send: (payload) => sendQqBot(payload),
    sendToChat: (chat, text, replyTo) => sendQqBotChat(chat, text, process.env, fetch, replyTo),
    async sendMediaToChat(chat, media, replyTo) {
        // Loaded here, not imported: qq-media.ts imports this module for the API helpers.
        const { sendQqMedia } = await import("./qq-media.js");
        return sendQqMedia({ chat, kind: media.kind, replyTo, ...("bytes" in media ? { bytes: media.bytes } : { url: media.url }) });
    },
    async startInbound(onMessage, signal, log) {
        const settings = qqBotSettings();
        if (!settings.appId || !settings.clientSecret) {
            log("ERROR: QQ Bot listener not started: OMC_QQBOT_APP_ID and OMC_QQBOT_CLIENT_SECRET are required");
            return;
        }
        await runQqBotInbound({
            settings: { ...settings, appId: settings.appId, clientSecret: settings.clientSecret },
            onMessage,
            signal,
            log,
        });
    },
};
