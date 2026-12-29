/**
 * QQ Bot adapter over the official bot API. Settings: OMC_QQBOT_APP_ID, OMC_QQBOT_CLIENT_SECRET, OMC_QQBOT_HOME_CHANNEL
 * ("c2c:<user openid>" or "group:<group openid>"), and the API roots OMC_QQBOT_TOKEN_URL and OMC_QQBOT_API_BASE (the
 * production defaults are used when they are unset). Inbound: an access token is requested, the gateway URL is read,
 * and the gateway WebSocket is identified with the token and the C2C and group @-message intents; dispatched messages
 * are handed on, and the listener applies the sender gate (pairing for unknown senders). Outbound: a message to the home conversation through the v2 messages endpoints.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter, ReplyTarget } from "./registry.js";
import { type WsOptions } from "./ws-client.js";
export interface QqBotSettings {
    appId?: string;
    clientSecret?: string;
    homeChannel?: string;
    tokenUrl: string;
    apiBase: string;
}
export declare function qqBotSettings(env?: NodeJS.ProcessEnv): QqBotSettings;
/** An access token, requested with the app id and secret and kept until shortly before it expires. */
export declare class QqBotToken {
    private readonly settings;
    private readonly fetchImpl;
    private readonly now;
    private cached?;
    constructor(settings: {
        appId: string;
        clientSecret: string;
        tokenUrl: string;
    }, fetchImpl?: typeof fetch, now?: () => number);
    get(): Promise<string>;
}
interface GatewayFrame {
    op?: unknown;
    s?: unknown;
    t?: unknown;
    d?: unknown;
}
/** The inbound message of one dispatch frame, or null for any other event. */
export declare function qqBotInbound(frame: GatewayFrame): InboundMessage | null;
export interface QqBotInboundOptions {
    settings: QqBotSettings & {
        appId: string;
        clientSecret: string;
    };
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: typeof fetch;
    connect?: WsOptions["connect"];
}
/**
 * Runs one identified gateway session at a time. A reconnect request, an invalid session or a dropped socket ends the
 * session; the loop then asks for a new gateway after RETRY_MS.
 */
export declare function runQqBotInbound(options: QqBotInboundOptions): Promise<void>;
/**
 * The endpoint of a chat id, `c2c:<openid>` or `group:<openid>`, for one leaf: `messages` or `files`. Null for any other
 * chat id.
 */
export declare function qqChatPath(chat: string, leaf: "messages" | "files"): string | null;
/**
 * POSTs one JSON body to an API path with the bot's access token and returns the parsed response. Throws on a refused
 * request, so the caller decides what a failure means. `timeoutMs` bounds the whole request, body upload included.
 */
export declare function postQqApi(settings: QqBotSettings & {
    appId: string;
    clientSecret: string;
}, path: string, body: unknown, fetchImpl: typeof fetch, timeoutMs?: number): Promise<unknown>;
/** Sends the notification to the home conversation through the v2 messages endpoint. */
export declare function sendQqBot(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/**
 * The passive-reply fields of a message body: the inbound message id, and the sequence of the reply. One reply answers
 * one message here, so the sequence is always 1. Without a target the body starts a new message.
 */
export declare function qqReplyFields(replyTo?: ReplyTarget): {
    msg_id?: string;
    msg_seq?: number;
};
/** Sends text to a conversation by its chat id (`c2c:<openid>` or `group:<openid>`). */
export declare function sendQqBotChat(chat: string, text: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, replyTo?: ReplyTarget): Promise<NotificationResult>;
export declare const qqBotAdapter: PlatformAdapter;
export {};
