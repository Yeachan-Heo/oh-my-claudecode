/**
 * Zalo Bot adapter. Inbound: a webhook on OMC_ZALO_BOT_HOST:OMC_ZALO_BOT_PORT at /zalo-bot-webhook, accepted only when
 * the X-Bot-Api-Secret-Token header equals OMC_ZALO_BOT_SECRET. Outbound: sendMessage of the Zalo Bot API for the chat
 * OMC_ZALO_BOT_HOME_CHANNEL, with the bot token OMC_ZALO_BOT_TOKEN in the request path (never logged).
 * Settings: OMC_ZALO_BOT_TOKEN, OMC_ZALO_BOT_SECRET, OMC_ZALO_BOT_HOME_CHANNEL, OMC_ZALO_BOT_PORT (default 8649),
 * OMC_ZALO_BOT_HOST (default 127.0.0.1).
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { PlatformAdapter } from "./registry.js";
import { type WebhookRoute } from "./webhook-channel.js";
export declare const ZALO_BOT_PATH = "/zalo-bot-webhook";
export interface ZaloBotSettings {
    token?: string;
    secret?: string;
    homeChannel?: string;
    host: string;
    port: number;
}
export declare function zaloBotSettings(env?: NodeJS.ProcessEnv): ZaloBotSettings;
/** The secret header is checked before the body is parsed; only text messages are delivered. */
export declare function zaloBotRoute(secret: string): WebhookRoute;
/** sendMessage of the Zalo Bot API to the home chat. The token stays in the URL and out of every message. */
export declare function sendZaloBot(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export declare const zaloBotAdapter: PlatformAdapter;
