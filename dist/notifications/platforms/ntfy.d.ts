/**
 * ntfy adapter: publishes notifications to a topic and reads the topic's JSON stream for inbound messages.
 * Settings come from the environment: OMC_NTFY_TOPIC, OMC_NTFY_SERVER_URL (default https://ntfy.sh),
 * OMC_NTFY_TOKEN (Bearer token, or user:password for Basic), OMC_NTFY_PUBLISH_TOPIC, OMC_NTFY_MARKDOWN=1.
 * The topic is the sender identity; the Title header is not used for authorization. Inbound needs OMC_NTFY_TOKEN:
 * without a token the subscription is not opened, because on a public topic the name is the only secret. Allow-listing
 * a topic trusts every publisher on it. Each publication carries the tag "omc"; inbound messages with that tag are
 * this adapter's own output and are not delivered.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** ntfy caps one message at 4096 bytes; longer text is published as several messages. */
export declare const NTFY_MAX_MESSAGE_BYTES = 4096;
export interface NtfySettings {
    serverUrl: string;
    topic: string;
    publishTopic: string;
    token?: string;
    markdown: boolean;
}
export declare function ntfySettings(env?: NodeJS.ProcessEnv): NtfySettings | null;
/** Startup warnings for inbound: the topic is the sender identity, and a token does not make it private. */
export declare function ntfyInboundWarnings(settings: NtfySettings): string[];
/** Basic for "user:password", Bearer for an access token. */
export declare function ntfyAuthorization(token: string | undefined): string | undefined;
/** Split text into publications of at most NTFY_MAX_MESSAGE_BYTES UTF-8 bytes, never inside a character. */
export declare function splitForNtfy(text: string): string[];
/** Publish the payload as one or more messages; stops at the first failed publication. */
export declare function sendNtfy(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
export interface NtfyInboundOptions {
    settings: NtfySettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: typeof fetch;
    /** Waits between reconnects; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** Longest silence before the stream is reopened; injected by tests. */
    idleMs?: number;
}
/**
 * Keep one subscription to the topic open until the signal aborts. A 401 or 404 ends the loop with one log line;
 * other failures reconnect after RETRY_DELAYS_MS.
 */
export declare function runNtfyInbound(options: NtfyInboundOptions): Promise<void>;
export declare const ntfyAdapter: PlatformAdapter;
