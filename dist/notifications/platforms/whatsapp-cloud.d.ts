/**
 * WhatsApp Cloud API adapter (Meta Graph API). Outbound: text and approval buttons posted to
 * graph.facebook.com/<version>/<phone number id>/messages. Inbound: Meta's webhook at WHATSAPP_CLOUD_PATH on
 * OMC_WHATSAPP_CLOUD_HOST:OMC_WHATSAPP_CLOUD_PORT (default 127.0.0.1:8652); a public HTTPS address in front of it is the
 * owner's own tunnel. Settings are read from OMC_WHATSAPP_CLOUD_* variables; the adapter is active only with
 * OMC_WHATSAPP_CLOUD=1, and senders are listed in OMC_WHATSAPP_CLOUD_ALLOWED_USERS. Images, audio and documents are
 * fetched by media id after the webhook has answered, only for senders on the allow list, and go through the channel
 * media classifier and limits when OMC_CHANNEL_MEDIA=1.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { PlatformAdapter } from "./registry.js";
import { type WebhookRoute } from "./webhook-channel.js";
export declare const WHATSAPP_CLOUD_PATH = "/whatsapp/webhook";
/** The Cloud API accepts text bodies of up to 4096 characters. */
export declare const WHATSAPP_CLOUD_MAX_TEXT_CHARS = 4096;
export interface WhatsAppCloudSettings {
    phoneNumberId?: string;
    accessToken?: string;
    appSecret?: string;
    verifyToken?: string;
    wabaId?: string;
    homeChannel?: string;
    apiVersion: string;
    host: string;
    port: number;
}
export declare function whatsAppCloudSettings(env?: NodeJS.ProcessEnv): WhatsAppCloudSettings;
/** The text cut into parts of at most maxChars characters, never inside a code point. */
export declare function splitForWhatsAppCloud(text: string, maxChars?: number): string[];
/** Sends the notification to the home number. An approval request ends with the two buttons. */
export declare function sendWhatsAppCloud(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/**
 * The read receipt and typing indicator of an inbound message, sent while it is handled. Best effort: a failure never
 * drops the message. This is the adapter's beforePrompt hook.
 */
export declare function whatsAppCloudBeforePrompt(message: InboundMessage, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<boolean>;
export interface WhatsAppCloudMediaOptions {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    /** Where the files of messages are saved. Defaults to the global notify/whatsapp-cloud-inbox folder. */
    inboxDir?: string;
    /** Largest file that is not an image, in bytes. Defaults to notifications.reply.mediaMaxMb. */
    maxBytes?: number;
    /** Sender gate; defaults to the WhatsApp Cloud allow list. */
    allowed?: (senderId: string) => boolean;
    /** Turns an audio file into its text. Defaults to the channel audio transcription. */
    transcribe?: (audioPath: string) => Promise<string>;
}
/**
 * Fetches the deferred files of a WhatsApp Cloud message and sets its text, in the adapter's beforePrompt hook. Returns
 * false when the sender is no longer allowed, before any file is fetched. Never throws.
 */
export declare function renderWhatsAppCloudMedia(message: InboundMessage, options?: WhatsAppCloudMediaOptions): Promise<boolean>;
export interface WhatsAppCloudRouteOptions {
    settings: WhatsAppCloudSettings;
    /** Sender gate. A sender it refuses gets no message, and no file of its message is named. */
    allowed: (senderId: string) => boolean;
    /** Receives one line for each message of a sender the gate refuses. */
    log?: (line: string) => void;
}
/** The Meta webhook: GET answers the subscription challenge, POST is checked by the app secret, then parsed. */
export declare function whatsAppCloudRoute(options: WhatsAppCloudRouteOptions): WebhookRoute;
export declare const whatsAppCloudAdapter: PlatformAdapter;
