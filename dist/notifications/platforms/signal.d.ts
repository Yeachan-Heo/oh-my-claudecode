/**
 * Signal adapter over the HTTP daemon of signal-cli (`signal-cli daemon --http`). Inbound messages arrive as
 * server-sent events on /api/v1/events; outbound messages are JSON-RPC `send` calls on /api/v1/rpc.
 * Settings come from the environment: OMC_SIGNAL_ACCOUNT (the linked number, required), OMC_SIGNAL_RECIPIENT (the
 * number notifications go to), OMC_SIGNAL_BASE_URL (default http://127.0.0.1:8080), OMC_SIGNAL_SELF_CHAT=1 (Note to
 * Self only). Group messages are ignored. Sender admission (pairing, OMC_SIGNAL_ALLOWED_USERS) is the caller's gate.
 * The self-chat rules and the event shape follow letta-code src/channels/signal (Apache-2.0).
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundMessage } from "../inbound-router.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** Signal accepts one message of this size; longer text is sent as several messages. */
export declare const SIGNAL_MAX_MESSAGE_CHARS = 8000;
export interface SignalSettings {
    baseUrl: string;
    account: string;
    recipient?: string;
    selfChat: boolean;
}
export declare function signalSettings(env?: NodeJS.ProcessEnv): SignalSettings | null;
/** Split text into sends of at most SIGNAL_MAX_MESSAGE_CHARS characters, never inside a code point. */
export declare function splitForSignal(text: string): string[];
/** Send the payload as one or more messages to the recipient; stops at the first failed send. */
export declare function sendSignal(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, sentFile?: string): Promise<NotificationResult>;
/**
 * The inbound message of one receive event, or null when the event is not a message to hand on: another account's
 * event, an echo of this account, a group message, or (in self-chat mode) anything but a note to self.
 */
export declare function signalMessageFromEvent(data: string, settings: SignalSettings, now?: number, sentFile?: string): InboundMessage | null;
export interface SignalInboundOptions {
    settings: SignalSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: typeof fetch;
    /** The file of sent timestamps; the default is the shared OMC state file. */
    sentFile?: string;
    /** Waits between reconnects; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}
/**
 * Keep one event subscription open until the signal aborts. A failed subscribe or a broken stream is logged and
 * reconnected after RETRY_DELAYS_MS.
 */
export declare function runSignalInbound(options: SignalInboundOptions): Promise<void>;
export declare const signalAdapter: PlatformAdapter;
