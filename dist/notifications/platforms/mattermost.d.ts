/**
 * Mattermost adapter: posts notifications to one channel through the REST v4 API and reads posts from the WebSocket
 * event stream. The wire protocol (GET /api/v4/users/me, POST /api/v4/posts, /api/v4/websocket opened with an
 * authentication_challenge, "posted" events carrying a JSON encoded post) follows the Hermes Agent Mattermost adapter
 * (MIT, plugins/platforms/mattermost/adapter.py).
 * Settings come from the environment: OMC_MATTERMOST_URL, OMC_MATTERMOST_TOKEN, OMC_MATTERMOST_CHANNEL (the channel
 * that notifications go to), OMC_MATTERMOST_CHANNEL_PROMPTS (a JSON object of channel id to prompt).
 * A direct message is always accepted; a channel post is accepted when it mentions the bot or answers a notification
 * this adapter sent.
 */
import type { NotificationPayload, NotificationResult } from "../types.js";
import type { InboundHandler, PlatformAdapter } from "./registry.js";
/** Mattermost refuses a post above its MaxPostSize (16383 characters by default); longer text is posted in parts. */
export declare const MATTERMOST_MAX_POST_CHARS = 16000;
export interface MattermostSettings {
    serverUrl: string;
    token: string;
    channelId?: string;
    /** Extra instructions per channel id, prefixed to the text of each accepted message in that channel. */
    channelPrompts: Map<string, string>;
}
/** The parts of a WebSocket the adapter uses; a test injects a stand-in with this surface. */
export interface MattermostSocket {
    send(data: string): void;
    close(): void;
    addEventListener(type: string, listener: (event: {
        data?: unknown;
    }) => void): void;
}
export type MattermostSocketConstructor = new (url: string) => MattermostSocket;
export interface MattermostInboundOptions {
    settings: MattermostSettings;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: typeof fetch;
    /** WebSocket constructor for the event stream; defaults to the global one. Injected by tests. */
    webSocketImpl?: MattermostSocketConstructor;
    /** Waits between reconnects; injected by tests. */
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    /** Silence after which a connection is closed; injected by tests. */
    idleMs?: number;
    /** Interval of the client ping; injected by tests. */
    pingMs?: number;
    /** True when a message id is a notification this adapter sent; the adapter's start passes the session registry lookup. */
    isNotificationReply: (messageId: string) => boolean;
}
export declare function parseChannelPrompts(raw: string | undefined): Map<string, string>;
export declare function mattermostSettings(env?: NodeJS.ProcessEnv): MattermostSettings | null;
export declare function sendMattermost(payload: NotificationPayload, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch): Promise<NotificationResult>;
/** Pause before the next connection: 2 s after the first loss, doubling, at most 60 s. */
export declare function mattermostReconnectDelayMs(attempt: number): number;
/**
 * Keep the WebSocket open until the signal aborts. A lost connection is reopened after the reconnect pause; the
 * pause starts again at 2 s once a connection has authenticated. A rejected token ends the loop with one log line.
 */
export declare function runMattermostInbound(options: MattermostInboundOptions): Promise<void>;
export declare const mattermostAdapter: PlatformAdapter;
