/**
 * SMS adapter over Twilio. Outbound: the Twilio REST API (Messages.json) sends to OMC_SMS_HOME_CHANNEL. Inbound: a
 * webhook server on OMC_SMS_WEBHOOK_HOST:OMC_SMS_WEBHOOK_PORT (default 127.0.0.1:8080) at /webhooks/twilio, which
 * accepts only POSTs whose X-Twilio-Signature matches the public OMC_SMS_WEBHOOK_URL. The signing scheme, the port
 * variant of the URL, the echo check and the plain-text rules follow hermes-agent plugins/platforms/sms/adapter.py (MIT).
 * Settings: OMC_SMS_ACCOUNT_SID, OMC_SMS_AUTH_TOKEN, OMC_SMS_PHONE_NUMBER (E.164 sender, also the echo filter),
 * OMC_SMS_HOME_CHANNEL (E.164 recipient), OMC_SMS_WEBHOOK_URL, OMC_SMS_WEBHOOK_HOST, OMC_SMS_WEBHOOK_PORT,
 * OMC_SMS_INSECURE_NO_SIGNATURE=true (local development only: skips the signature check; refused unless the webhook
 * host is loopback).
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** One SMS carries at most 1600 characters; longer text is sent as several messages. */
export declare const SMS_MAX_MESSAGE_CHARS = 1600;
export interface SmsSettings {
    accountSid?: string;
    authToken?: string;
    phoneNumber?: string;
    homeChannel?: string;
    webhookUrl?: string;
    webhookHost: string;
    webhookPort: number;
    insecureNoSignature: boolean;
}
export declare function smsSettings(env?: NodeJS.ProcessEnv): SmsSettings;
/** Keeps the country code and the last four digits; a short value is hidden completely. */
export declare function redactPhone(phone: string): string;
export declare function stripMarkdownForSms(text: string): string;
/** Split into parts of at most SMS_MAX_MESSAGE_CHARS characters, cut at the last newline or space when there is one. */
export declare function splitForSms(text: string): string[];
/** X-Twilio-Signature: HMAC-SHA1 in base64 over the URL, then each form parameter name and value, sorted by name. */
export declare function twilioSignature(authToken: string, url: string, params: ReadonlyMap<string, string>): string;
/** Twilio may sign the URL with or without its default port, so both forms are tried. */
export declare function validateTwilioSignature(authToken: string, url: string, params: ReadonlyMap<string, string>, signature: string): boolean;
/** Send the payload to the home channel as one or more SMS messages; stops at the first failed one. */
export declare function sendSms(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export interface SmsWebhookOptions {
    settings: SmsSettings;
    onMessage: InboundHandler;
    log: (message: string) => void;
}
export interface SmsWebhook {
    /** The bound port; differs from the setting when the setting is 0. */
    readonly port: number;
    close(): Promise<void>;
}
/**
 * Start the Twilio webhook. Refuses to start without OMC_SMS_WEBHOOK_URL, the auth token and the own number, unless
 * signature validation is switched off for development.
 */
export declare function startSmsWebhook(options: SmsWebhookOptions): Promise<SmsWebhook>;
export declare const smsAdapter: PlatformAdapter;
