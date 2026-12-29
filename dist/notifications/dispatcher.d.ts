/**
 * Notification Dispatcher
 *
 * Sends notifications to configured platforms (Discord, Telegram, Slack, webhook).
 * All sends are non-blocking with timeouts. Failures are swallowed to avoid
 * blocking hooks.
 */
import { type RequestOptions } from "https";
import type { DiscordNotificationConfig, DiscordBotNotificationConfig, TelegramNotificationConfig, SlackNotificationConfig, SlackBotNotificationConfig, FeishuNotificationConfig, WebhookNotificationConfig, NotificationPayload, NotificationResult, NotificationPlatform, DispatchResult, NotificationConfig, NotificationEvent } from "./types.js";
/** Overall dispatch timeout for all platforms combined. Must be >= SEND_TIMEOUT_MS */
export declare const DISPATCH_TIMEOUT_MS = 15000;
/**
 * Request options for a JSON POST to a Telegram Bot API path: IPv4, the send timeout and the configured proxy.
 * Used by sendTelegram and by the channel stream transport (channel-transports.ts).
 */
export declare function telegramApiRequestOptions(path: string, bodyLength: number, contentType?: string, timeoutMs?: number): RequestOptions;
/** Normalized Discord tags as the legacy stop callback sends them: `role:ID` becomes `<@&ID>`, a bare numeric id `<@ID>`. */
export declare function normalizeDiscordTagList(tagList?: string[]): string[];
/** Telegram tags as the legacy stop callback sends them: each with a leading `@`. */
export declare function normalizeTelegramTagList(tagList?: string[]): string[];
/** Puts the tags on their own line above the message, as the legacy stop callback does. */
export declare function prefixMessageWithTags(message: string, tags: string[]): string;
/**
 * Send notification via Discord webhook.
 */
export declare function sendDiscord(config: DiscordNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via Discord Bot API (token + channel ID). Bot token and channel ID should be resolved in config layer.
 * With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each with the mention; without it the text is cut
 * to one message, as before.
 */
export declare function sendDiscordBot(config: DiscordBotNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/** The message ids that reply correlation registers for a result: every part of a split message, also a partial one. */
export declare function replyMessageIds(result: NotificationResult): string[];
/**
 * Send notification via Telegram bot API. With OMC_CHANNEL_MEDIA=1 a text longer than one message goes out in
 * several messages, cut at line ends; without it the text goes out whole, as before.
 */
export declare function sendTelegram(config: TelegramNotificationConfig, payload: NotificationPayload, options?: {
    replyMarkup?: unknown;
}): Promise<NotificationResult>;
export interface TelegramDocumentInput {
    /** Absolute path of a regular file; the caller has checked that it lies inside the project. */
    filePath: string;
    /** Name shown in the chat. Quotes and line breaks are replaced. */
    fileName: string;
    caption?: string;
    /** Message id to reply to, sent as reply_to_message_id. Telegram refuses an id that is not a message of the chat. */
    replyTo?: string;
}
/**
 * Send a file to a Telegram chat with sendDocument. Error texts never contain the bot token.
 */
export declare function sendTelegramDocument(config: TelegramNotificationConfig, input: TelegramDocumentInput): Promise<NotificationResult>;
/** How a file is sent to Telegram: as a document, a photo, a video or a voice note. */
export type TelegramUploadKind = "document" | "photo" | "video" | "voice";
export interface TelegramFileInput extends TelegramDocumentInput {
    kind: TelegramUploadKind;
}
/**
 * Send a file to a Telegram chat as the kind it names. The caller checks that the bytes fit the kind. Error texts
 * never contain the bot token.
 */
export declare function sendTelegramFile(config: TelegramNotificationConfig, input: TelegramFileInput): Promise<NotificationResult>;
export interface TelegramVoiceInput {
    /** Absolute path of an OGG/Opus file. The caller removes it after the send. */
    oggPath: string;
    /** Message id of the text notification this voice note answers. */
    replyTo?: string;
}
/** Send an OGG/Opus file to a Telegram chat with sendVoice (a voice note). Error texts never contain the bot token. */
export declare function sendTelegramVoice(config: TelegramNotificationConfig, input: TelegramVoiceInput): Promise<NotificationResult>;
/**
 * Send notification via Slack incoming webhook.
 */
export declare function sendSlack(config: SlackNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via Slack Bot Web API (chat.postMessage). Returns message timestamp (ts) as messageId for reply
 * correlation. With OMC_CHANNEL_MEDIA=1 a long text goes out as several messages, each
 * with the mention, of at most `textChunkLimit` characters (default 8000); without it the text goes out whole, as before.
 */
export declare function sendSlackBot(config: SlackBotNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification to a Feishu or Lark group chat (IM API, text message).
 * Returns the new message ID for reply correlation. Failures are not retried.
 */
export declare function sendFeishu(config: FeishuNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via generic webhook (POST JSON).
 */
export declare function sendWebhook(config: WebhookNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Get the effective platform config for an event.
 * Event-level config overrides top-level defaults.
 */
export declare function getEffectivePlatformConfig<T>(platform: NotificationPlatform, config: NotificationConfig, event: NotificationEvent): T | undefined;
/**
 * Dispatch notifications to all enabled platforms for an event.
 *
 * When platforms is given (a list or a set), only those platforms are sent to,
 * even if other platforms are enabled in the config.
 *
 * Runs all sends in parallel with an overall timeout.
 * Individual failures don't block other platforms.
 */
export declare function dispatchNotifications(config: NotificationConfig, event: NotificationEvent, payload: NotificationPayload, platformMessages?: Map<NotificationPlatform, string>, 
/** When given, only these platforms are sent to; omitted means every configured platform. */
platforms?: readonly NotificationPlatform[] | ReadonlySet<NotificationPlatform>): Promise<DispatchResult>;
