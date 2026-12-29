/**
 * Notification System - Public API
 *
 * Multi-platform lifecycle notifications for oh-my-claudecode.
 * Sends notifications to Discord, Telegram, Slack, and generic webhooks
 * on session lifecycle events.
 *
 * Usage:
 *   import { notify } from '../notifications/index.js';
 *   await notify('session-start', { sessionId, projectPath, ... });
 */
export type { NotificationEvent, NotificationPlatform, NotificationConfig, NotificationProfilesConfig, NotificationPayload, NotificationResult, DispatchResult, DiscordNotificationConfig, DiscordBotNotificationConfig, TelegramNotificationConfig, SlackNotificationConfig, SlackBotNotificationConfig, WebhookNotificationConfig, EventNotificationConfig, } from "./types.js";
export type { HookNotificationConfig, HookEventConfig, PlatformTemplateOverride, TemplateVariable, } from "./hook-config-types.js";
export type { TelegramDocumentInput } from "./dispatcher.js";
export { dispatchNotifications, sendDiscord, sendDiscordBot, sendTelegram, sendTelegramDocument, sendSlack, sendSlackBot, sendWebhook, } from "./dispatcher.js";
export { formatNotification, formatSessionStart, formatSessionEnd, formatSessionIdle, formatAskUserQuestion, formatAgentCall, parseTmuxTail, } from "./formatter.js";
export { getCurrentTmuxSession, getCurrentTmuxPaneId, getCurrentHerdrPaneId, getTeamTmuxSessions, getTeamHerdrWorkspaces, formatTmuxInfo, } from "./tmux.js";
export { getNotificationConfig, isEventEnabled, getEnabledPlatforms, getVerbosity, getTmuxTailLines, isEventAllowedByVerbosity, shouldIncludeTmuxTail, } from "./config.js";
export { getHookConfig, resolveEventTemplate, resetHookConfigCache, mergeHookConfigIntoNotificationConfig, } from "./hook-config.js";
export { interpolateTemplate, validateTemplate, computeTemplateVariables, } from "./template-engine.js";
export { verifySlackSignature, isTimestampValid, validateSlackEnvelope, validateSlackMessage, SlackConnectionStateTracker, } from "./slack-socket.js";
export type { SlackConnectionState, SlackValidationResult, SlackSocketEnvelope, } from "./slack-socket.js";
export { redactTokens } from "./redact.js";
export { reescalateStale } from "./escalation.js";
/**
 * Session-start notice for switches that wait for a decision. The dependency-free helper under scripts/lib is loaded
 * only when OMC_WHATS_NEW_NOTICE=1, so importing notifications never touches zod or the whats-new feature graph and
 * enabling the switch works in plugin installs without node_modules.
 */
export declare function whatsNewNotice(): Promise<string>;
import type { NotificationEvent, NotificationPlatform, NotificationPayload, DispatchResult } from "./types.js";
import { type PresenceReading } from "../lib/presence.js";
import { replyMessageIds } from "./dispatcher.js";
/**
 * Registers every message id of each dispatch result for reply correlation. A split message has one id per part, so a
 * reply to any part, not only the last, reaches the session that sent it.
 */
export declare function registerDispatchReplies(payload: NotificationPayload, results: ReadonlyArray<Parameters<typeof replyMessageIds>[0]>): Promise<void>;
/**
 * High-level notification function.
 *
 * Reads config, checks if the event is enabled, formats the message,
 * and dispatches to all configured platforms. Non-blocking, swallows errors.
 *
 * @param event - The notification event type
 * @param data - Partial payload data (message will be auto-formatted if not provided)
 * @returns DispatchResult or null if notifications are not configured/enabled
 */
export declare function notify(event: NotificationEvent, data: Partial<NotificationPayload> & {
    sessionId: string;
    profileName?: string;
    /** Send only to these platforms (an empty list sends nothing); omitted sends to every configured platform. */
    platforms?: NotificationPlatform[];
    /** Presence reading the caller already took; notify() uses it instead of reading the source again. */
    presence?: PresenceReading;
}): Promise<DispatchResult | null>;
