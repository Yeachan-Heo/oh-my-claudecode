/**
 * Notification Configuration Reader
 *
 * Reads notification config from .omc-config.json and provides
 * backward compatibility with the old stopHookCallbacks format.
 */
import type { NotificationConfig, NotificationEvent, NotificationPlatform, VerbosityLevel } from "./types.js";
import { type FollowThroughPolicy } from "../features/commitments/store.js";
/**
 * Whether the notifications file passes JSON.parse, the way the sender reads it: a file that does not is read as if it had no sections.
 * A missing file passes. A file that cannot be read passes too, since it has no text to fail; its read problem is reported elsewhere.
 */
export declare function notificationsFileIsJson(): boolean;
/**
 * Validate Discord mention format: <@USER_ID> or <@&ROLE_ID>.
 * Returns the mention string if valid, undefined otherwise.
 */
export declare function validateMention(raw: string | undefined): string | undefined;
/**
 * Validate Slack channel name or ID format.
 * Accepts:
 *   - Channel ID: C or G followed by 8-11 uppercase alphanumeric chars (e.g. "C1234567890")
 *   - Channel name: optional # prefix, lowercase letters/numbers/hyphens/underscores (max 80 chars)
 * Rejects control characters, shell metacharacters, and path traversal sequences.
 * Returns the channel string if valid, undefined otherwise.
 */
export declare function validateSlackChannel(raw: string | undefined): string | undefined;
/**
 * Validate Slack username format.
 * Accepts alphanumeric characters, spaces, hyphens, underscores, periods, apostrophes (max 80 chars).
 * Rejects control characters, shell metacharacters, and path traversal sequences.
 * Returns the username string if valid, undefined otherwise.
 */
export declare function validateSlackUsername(raw: string | undefined): string | undefined;
/**
 * Validate Slack mention format.
 * Accepts: <@UXXXXXXXX> (user), <!channel>, <!here>, <!everyone>, <!subteam^SXXXXXXXXX> (user group).
 * Returns the mention string if valid, undefined otherwise.
 */
export declare function validateSlackMention(raw: string | undefined): string | undefined;
/**
 * Parse a validated mention into allowed_mentions structure for Discord API.
 */
export declare function parseMentionAllowedMentions(mention: string | undefined): {
    users?: string[];
    roles?: string[];
};
/**
 * Build notification config from environment variables.
 * This enables zero-config notification setup - just set env vars in .zshrc.
 */
export declare function buildConfigFromEnv(env?: NodeJS.ProcessEnv): NotificationConfig | null;
/**
 * Get the effective verbosity level.
 *
 * Priority: OMC_NOTIFY_VERBOSITY env var > config.verbosity > "session" default.
 * Invalid env var values are ignored (fall back to config or default).
 */
export declare function getVerbosity(config: NotificationConfig): VerbosityLevel;
/**
 * Get the effective tmux tail line count.
 *
 * Priority: OMC_NOTIFY_TMUX_TAIL_LINES env var > config.tmuxTailLines > 15 default.
 * Invalid values are ignored (fall back to config or default).
 */
export declare function getTmuxTailLines(config: NotificationConfig): number;
/** True for the events sent by `omc event-watch`: they take no chat reply and no pane. */
export declare function isEventWatchEvent(event: NotificationEvent): boolean;
/**
 * Check if an event is allowed by the given verbosity level.
 *
 * Level matrix:
 * - minimal: session-start, session-end, session-idle
 * - session: same as minimal (tmux tail handled separately)
 * - agent:   session events + agent-call
 * - verbose: all events except compaction events
 * - compaction events at every level: only when isCompactionEventSwitchedOn is true
 */
export declare function isEventAllowedByVerbosity(verbosity: VerbosityLevel, event: NotificationEvent): boolean;
/**
 * Whether a compaction notice is switched on: OMC_NOTIFY_COMPACTION=1, or events.<event>.enabled in the
 * notification config. Off by default. Hooks call this before they spawn the notification child, so with
 * the switch off nothing is spawned.
 */
export declare function isCompactionEventSwitchedOn(config: NotificationConfig | null, event: NotificationEvent): boolean;
/**
 * Check if tmux tail content should be included at the given verbosity level.
 *
 * Returns true for session, agent, verbose. Returns false for minimal.
 */
export declare function shouldIncludeTmuxTail(verbosity: VerbosityLevel): boolean;
/**
 * Environment a session-end process needs to deliver and record a notification: the outbox and ledger switches and,
 * with the outbox on, the variables that any configured webhook names in secretEnv.
 */
export declare function deliveryEnvironmentKeys(env?: NodeJS.ProcessEnv): string[];
/**
 * Get the notification configuration.
 *
 * When a profile name is provided (or set via OMC_NOTIFY_PROFILE env var),
 * the corresponding named profile from `notificationProfiles` is used.
 * Falls back to the default `notifications` config if the profile is not found.
 *
 * Reads from .omc-config.json, looking for the `notifications` key.
 * When file config exists, env-derived platforms are merged in to fill
 * missing platform blocks (file fields take precedence).
 * Falls back to migrating old `stopHookCallbacks` if present.
 * Returns null if no notification config is found.
 *
 * @param profileName - Optional profile name (overrides OMC_NOTIFY_PROFILE env var)
 * @param environment - Where the platform secrets come from. The default adds the secrets helper, which starts a program
 *   when OMC_SECRETS_HELPER=1; a caller that must start no program passes the process environment.
 * @param options - `quiet` drops the warning for a profile that is not found; the config is the same either way.
 */
export declare function getNotificationConfig(profileName?: string, environment?: () => NodeJS.ProcessEnv, options?: {
    quiet?: boolean;
}): NotificationConfig | null;
/**
 * The raw `escalation` section of .omc-config.json (same file as `notifications`), or undefined when absent.
 * Validation and defaults live in escalation.ts (getEscalationSettings).
 */
export declare function getEscalationSection(): unknown;
/**
 * The discord-bot token that a scheduled job reads from .omc-config.json. The job starts with an empty environment, so only the
 * `notifications` section reaches it, and getNotificationConfig gives no config for a section without a boolean `enabled`.
 */
export declare function getFileDiscordBotToken(): string | undefined;
/**
 * Check if a specific event has any enabled platform.
 */
export declare function isEventEnabled(config: NotificationConfig, event: NotificationEvent): boolean;
/**
 * Get list of enabled platforms for an event.
 */
export declare function getEnabledPlatforms(config: NotificationConfig, event: NotificationEvent): NotificationPlatform[];
/**
 * Resolve bot credentials used by the reply listener daemon.
 * Supports both top-level and event-level platform configs.
 */
export declare function getReplyListenerPlatformConfig(config: NotificationConfig | null): {
    telegramBotToken?: string;
    telegramChatId?: string;
    discordBotToken?: string;
    discordChannelId?: string;
    discordMention?: string;
    slackAppToken?: string;
    slackBotToken?: string;
    slackChannelId?: string;
    feishuAppId?: string;
    feishuAppSecret?: string;
    feishuChatId?: string;
    feishuDomain?: "feishu" | "lark";
    authorizedFeishuOpenIds?: string[];
};
/**
 * The reply-capable platforms (discord-bot, telegram, slack-bot) that are enabled. Empty when notifications are
 * disabled. Supports event-level platform config (not just top-level defaults).
 */
export declare function getReplyPlatforms(): ("discord-bot" | "telegram" | "slack-bot")[];
/** Whether Feishu is an enabled reply platform. getReplyPlatforms does not list it. */
export declare function isFeishuReplyEnabled(): boolean;
/**
 * `notifications.followThrough` of .omc-config.json: the owner's platform id and the chats whose messages may be read.
 * Throws on a malformed source so a typo never widens what is read.
 */
export declare function getFollowThroughConfig(): FollowThroughPolicy;
/**
 * What the reply listener daemon runs, or null when there is nothing to run.
 *
 * With reply listening on, it is the full reply config with the platform tokens. With reply listening off and a relay
 * configured, it is the relay inbound alone (relayOnly): no platform tokens, no routes, no X, and no other platform polled.
 * An explicit OMC_REPLY_ENABLED=false turns the whole daemon off, relay included.
 */
export declare function getReplyListenerConfig(): (import("./types.js").ReplyConfig & ReturnType<typeof getReplyListenerPlatformConfig>) | null;
/**
 * Whether reply listening is on: OMC_REPLY_ENABLED=false turns it off, =true turns it on, and an unset variable falls back to
 * `notifications.reply.enabled`. Reads only the given environment and the reply section.
 */
export declare function replyEnabledOf(env: NodeJS.ProcessEnv, replyRaw: {
    enabled?: unknown;
} | undefined): boolean;
/** replyEnabledOf with the reply section of the config file. Starts no process. */
export declare function replyEnabledFromConfig(env: NodeJS.ProcessEnv): boolean;
/**
 * Get reply injection configuration.
 *
 * Returns null when:
 * - Reply listening is disabled
 * - No reply-capable platform is configured: a bot platform (discord-bot, telegram, slack-bot, feishu) or an
 *   active chat adapter that takes input (startInbound); the relay adapter counts only with its URL set
 * - Notifications are globally disabled
 *
 * Reads from .omc-config.json notifications.reply section.
 * Environment variables override config file values:
 * - OMC_REPLY_ENABLED: enable reply listening (default: false)
 * - OMC_REPLY_POLL_INTERVAL_MS: polling interval in ms (default: 3000)
 * - OMC_REPLY_RATE_LIMIT: max messages per minute (default: 10)
 * - OMC_REPLY_DISCORD_USER_IDS: comma-separated authorized Discord user IDs
 * - OMC_REPLY_TELEGRAM_USER_IDS: comma-separated authorized Telegram user IDs (required for group chats)
 * - OMC_REPLY_INCLUDE_PREFIX: include visual prefix (default: true)
 *
 * SECURITY: Logs warning when Discord bot is enabled but authorizedDiscordUserIds is empty.
 */
export declare function getReplyConfig(): import("./types.js").ReplyConfig | null;
