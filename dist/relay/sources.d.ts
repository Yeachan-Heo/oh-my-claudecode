/**
 * Reply sources of the connector: Telegram getUpdates (text replies and button presses), Discord channel messages, and
 * Slack Socket Mode envelopes. Each one turns a platform event into a buffer record that names the platform message it
 * answers. The agent never talks to these platforms; it reads the records through the connector.
 */
import type { DiscordBotNotificationConfig, SlackBotNotificationConfig, TelegramNotificationConfig } from "../notifications/types.js";
import type { NewInboundRecord, InboundBuffer } from "./inbound-buffer.js";
type FetchLike = typeof fetch;
/** One Telegram update as a reply record, or null when it is not a reply in the configured chat. */
export declare function telegramRecord(update: unknown, chatId: string): NewInboundRecord | null;
/** One Discord message as a reply record, or null when it does not reference another message. */
export declare function discordRecord(message: unknown, channelId: string): NewInboundRecord | null;
/** Slack Socket Mode: acknowledges the envelope, and hands a thread reply in the configured channel to onRecord as a reply record. */
export declare function handleSlackEnvelope(envelope: unknown, channelId: string, onRecord: (record: NewInboundRecord) => void): string | undefined;
export interface TelegramPollResult {
    records: NewInboundRecord[];
    nextOffset: number;
}
/** One getUpdates call from `offset`. nextOffset is one past the last update seen, so a restart does not repeat it. */
export declare function pollTelegram(options: {
    token: string;
    chatId: string;
    offset: number;
    timeoutSeconds?: number;
    fetchImpl?: FetchLike;
    signal?: AbortSignal;
}): Promise<TelegramPollResult>;
export interface DiscordPollResult {
    records: NewInboundRecord[];
    lastId: string;
}
/**
 * Messages in the channel newer than `after`, oldest first. lastId is the newest id seen. Without `after` (a first start)
 * the poll reads only the newest message and returns no records, so the history is not replayed.
 */
export declare function pollDiscord(options: {
    token: string;
    channelId: string;
    after?: string;
    fetchImpl?: FetchLike;
    signal?: AbortSignal;
}): Promise<DiscordPollResult>;
export interface PlatformSourcesOptions {
    telegram?: TelegramNotificationConfig;
    discord?: DiscordBotNotificationConfig;
    slack?: SlackBotNotificationConfig;
    buffer: InboundBuffer;
    /** Stores the polling offsets, so a restart continues where it stopped. */
    cursorFile: string;
    signal: AbortSignal;
    log: (message: string) => void;
    fetchImpl?: FetchLike;
    /** Global WebSocket (Node 22+); Slack Socket Mode is not started without one. */
    WebSocketImpl?: new (url: string) => WebSocketLike;
}
/** The subset of the WebSocket API that Socket Mode uses. */
export interface WebSocketLike {
    onopen: (() => void) | null;
    onmessage: ((event: {
        data: unknown;
    }) => void) | null;
    onclose: (() => void) | null;
    onerror: (() => void) | null;
    send(data: string): void;
    close(): void;
}
/** Runs one loop per configured source until the signal aborts. A failing source retries with growing pauses. */
export declare function runPlatformSources(options: PlatformSourcesOptions): Promise<void>;
export {};
