/**
 * ntfy adapter: publishes notifications to a topic and reads the topic's JSON stream for inbound messages.
 * Settings come from the environment: OMC_NTFY_TOPIC, OMC_NTFY_SERVER_URL (default https://ntfy.sh),
 * OMC_NTFY_TOKEN (Bearer token, or user:password for Basic), OMC_NTFY_PUBLISH_TOPIC, OMC_NTFY_MARKDOWN=1.
 * The topic is the sender identity; the Title header is not used for authorization. Inbound needs OMC_NTFY_TOKEN:
 * without a token the subscription is not opened, because on a public topic the name is the only secret. Allow-listing
 * a topic trusts every publisher on it. Each publication carries the tag "omc"; inbound messages with that tag are
 * this adapter's own output and are not delivered. The token authenticates this client to the server, not the sender:
 * the topic must be reserved, or its write access restricted, on the server.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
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
/** Basic for "user:password", Bearer for an access token. */
export declare function ntfyAuthorization(token: string | undefined): string | undefined;
/** Split text into publications of at most NTFY_MAX_MESSAGE_BYTES UTF-8 bytes, never inside a character. */
export declare function splitForNtfy(text: string): string[];
/** Publish the payload as one or more messages; stops at the first failed publication. */
export declare function sendNtfy(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/**
 * Reply in the topic a command came from. The adapter publishes only to its publish topic, so a command from any other
 * topic gets no reply: the result says why, and nothing is published.
 */
export declare function replyNtfyInChat(message: InboundMessage, text: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/** Pause for ms, or until the signal aborts. The abort listener is removed when the pause ends on its own. */
export declare function delay(ms: number, signal: AbortSignal): Promise<void>;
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
