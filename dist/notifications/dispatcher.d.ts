/**
 * Notification Dispatcher
 *
 * Sends notifications to configured platforms (Discord, Telegram, Slack, webhook).
 * All sends are non-blocking with timeouts. Failures are swallowed to avoid
 * blocking hooks.
 */
import { type RequestOptions } from "https";
import type { DiscordNotificationConfig, DiscordBotNotificationConfig, TelegramNotificationConfig, SlackNotificationConfig, SlackBotNotificationConfig, FeishuNotificationConfig, WebhookNotificationConfig, NotificationPayload, NotificationResult, NotificationPlatform, DispatchResult, NotificationConfig, NotificationEvent } from "./types.js";
/**
 * Request options for a JSON POST to a Telegram Bot API path: IPv4, the send timeout and the configured proxy.
 * Used by sendTelegram and by the channel stream transport (channel-transports.ts).
 */
export declare function telegramApiRequestOptions(path: string, bodyLength: number, contentType?: string, timeoutMs?: number): RequestOptions;
/**
 * Send notification via Discord webhook.
 */
export declare function sendDiscord(config: DiscordNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via Discord Bot API (token + channel ID).
 * Bot token and channel ID should be resolved in config layer.
 */
export declare function sendDiscordBot(config: DiscordBotNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via Telegram bot API.
 * Uses native https module with IPv4 to avoid fetch/undici IPv6 connectivity issues.
 */
export declare function sendTelegram(config: TelegramNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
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
 * Send a file to a Telegram chat with sendDocument. The file is streamed from disk as multipart/form-data, so it is
 * never held in memory. Each refusal (configuration, token, not a regular file, over the Bot API limit) sends no request.
 * Error texts never contain the bot token.
 */
export declare function sendTelegramDocument(config: TelegramNotificationConfig, input: TelegramDocumentInput): Promise<NotificationResult>;
/**
 * Send notification via Slack incoming webhook.
 */
export declare function sendSlack(config: SlackNotificationConfig, payload: NotificationPayload): Promise<NotificationResult>;
/**
 * Send notification via Slack Bot Web API (chat.postMessage).
 * Returns message timestamp (ts) as messageId for reply correlation.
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
