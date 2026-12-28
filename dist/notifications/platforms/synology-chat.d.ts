/**
 * Synology Chat adapter. Inbound: an outgoing webhook on OMC_SYNOLOGY_CHAT_HOST:OMC_SYNOLOGY_CHAT_PORT at
 * /synology-chat-webhook, accepted only when the form field token equals OMC_SYNOLOGY_CHAT_TOKEN. Outbound: the
 * form field payload (JSON with text) posted to the incoming webhook URL OMC_SYNOLOGY_CHAT_WEBHOOK_URL, which must be
 * https. Settings: OMC_SYNOLOGY_CHAT_TOKEN, OMC_SYNOLOGY_CHAT_WEBHOOK_URL, OMC_SYNOLOGY_CHAT_PORT (default 8648),
 * OMC_SYNOLOGY_CHAT_HOST (default 127.0.0.1).
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { PlatformAdapter } from "./registry.js";
import { type WebhookRoute } from "./webhook-channel.js";
export declare const SYNOLOGY_CHAT_PATH = "/synology-chat-webhook";
export interface SynologyChatSettings {
    token?: string;
    webhookUrl?: string;
    host: string;
    port: number;
}
export declare function synologyChatSettings(env?: NodeJS.ProcessEnv): SynologyChatSettings;
/** Outgoing webhooks send form fields; the token field is the shared secret. */
export declare function synologyChatRoute(token: string): WebhookRoute;
/** Posts the text as the payload field of the incoming webhook. */
export declare function sendSynologyChat(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export declare const synologyChatAdapter: PlatformAdapter;
