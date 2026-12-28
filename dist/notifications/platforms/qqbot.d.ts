/**
 * QQ Bot adapter over the official bot API. Settings: OMC_QQBOT_APP_ID, OMC_QQBOT_CLIENT_SECRET, OMC_QQBOT_HOME_CHANNEL
 * ("c2c:<user openid>" or "group:<group openid>"), and the API roots OMC_QQBOT_TOKEN_URL and OMC_QQBOT_API_BASE (the
 * production defaults are used when they are unset). Inbound: an access token is requested, the gateway URL is read,
 * and the gateway WebSocket is identified with the token and the C2C and group @-message intents; dispatched messages
 * from allowed openids are handed on. Outbound: a message to the home conversation through the v2 messages endpoints.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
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
    senderAllowed: (senderId: string) => boolean;
    fetchImpl?: typeof fetch;
    connect?: WsOptions["connect"];
}
/**
 * Runs one identified gateway session at a time. A reconnect request, an invalid session or a dropped socket ends the
 * session; the loop then asks for a new gateway after RETRY_MS.
 */
export declare function runQqBotInbound(options: QqBotInboundOptions): Promise<void>;
/** Sends the notification to the home conversation through the v2 messages endpoint. */
export declare function sendQqBot(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export declare const qqBotAdapter: PlatformAdapter;
export {};
