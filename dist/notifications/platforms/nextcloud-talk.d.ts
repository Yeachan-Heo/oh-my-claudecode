/**
 * Nextcloud Talk adapter. Inbound: a bot webhook on OMC_NEXTCLOUD_TALK_HOST:OMC_NEXTCLOUD_TALK_PORT at
 * /nextcloud-talk-webhook, accepted only when X-Nextcloud-Talk-Signature is the HMAC-SHA256 of the random header
 * followed by the body, keyed with OMC_NEXTCLOUD_TALK_SECRET. Outbound: the Talk bot message endpoint of
 * OMC_NEXTCLOUD_TALK_BASE_URL for the room OMC_NEXTCLOUD_TALK_ROOM, signed the same way over the message text.
 * Settings: OMC_NEXTCLOUD_TALK_SECRET, OMC_NEXTCLOUD_TALK_BASE_URL, OMC_NEXTCLOUD_TALK_ROOM, OMC_NEXTCLOUD_TALK_PORT
 * (default 8647), OMC_NEXTCLOUD_TALK_HOST (default 127.0.0.1). The signing scheme follows the Talk bot API.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { PlatformAdapter } from "./registry.js";
import { type WebhookRoute } from "./webhook-channel.js";
export declare const NEXTCLOUD_TALK_PATH = "/nextcloud-talk-webhook";
export interface NextcloudTalkSettings {
    secret?: string;
    baseUrl?: string;
    room?: string;
    host: string;
    port: number;
}
export declare function nextcloudTalkSettings(env?: NodeJS.ProcessEnv): NextcloudTalkSettings;
/** Verifies the signature before the body is parsed; parses only "Create" events from people. */
export declare function nextcloudTalkRoute(secret: string): WebhookRoute;
/** Posts the message to the room as the bot. The random header and the signature cover the message text. */
export declare function sendNextcloudTalk(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export declare const nextcloudTalkAdapter: PlatformAdapter;
