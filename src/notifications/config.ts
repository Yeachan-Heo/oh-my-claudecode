/**
 * Notification Configuration Reader
 *
 * Reads notification config from .omc-config.json and provides
 * backward compatibility with the old stopHookCallbacks format.
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";
import type {
  NotificationConfig,
  NotificationEvent,
  NotificationPlatform,
  EventNotificationConfig,
  DiscordNotificationConfig,
  DiscordBotNotificationConfig,
  TelegramNotificationConfig,
  SlackBotNotificationConfig,
  VerbosityLevel,
} from "./types.js";
import {
  getHookConfig,
  mergeHookConfigIntoNotificationConfig,
} from "./hook-config.js";

const CONFIG_FILE = join(getClaudeConfigDir(), ".omc-config.json");
const DEFAULT_TMUX_TAIL_LINES = 15;


/**
 * Read raw config from .omc-config.json
 */
function readRawConfig(): Record<string, unknown> | null {
  if (!existsSync(CONFIG_FILE)) return null;
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
  } catch {
    return null;
  }
}

/**
 * Migrate old stopHookCallbacks config to new notification format.
 * This provides backward compatibility for existing users.
 */
function migrateStopHookCallbacks(
  raw: Record<string, unknown>,
): NotificationConfig | null {
  const callbacks = raw.stopHookCallbacks as
    | Record<string, unknown>
    | undefined;
  if (!callbacks) return null;

  const config: NotificationConfig = {
    enabled: true,
    events: {
      "session-end": { enabled: true },
    },
  };

  // Migrate Telegram config
  const telegram = callbacks.telegram as Record<string, unknown> | undefined;
  if (telegram?.enabled) {
    const telegramConfig: TelegramNotificationConfig = {
      enabled: true,
      botToken: (telegram.botToken as string) || "",
      chatId: (telegram.chatId as string) || "",
    };
    config.telegram = telegramConfig;
  }

  // Migrate Discord config
  const discord = callbacks.discord as Record<string, unknown> | undefined;
  if (discord?.enabled) {
    const discordConfig: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: (discord.webhookUrl as string) || "",
    };
    config.discord = discordConfig;
  }

  return config;
}

/**
 * Normalize an optional string: trim whitespace, return undefined if empty.
 */
function normalizeOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Validate Discord mention format: <@USER_ID> or <@&ROLE_ID>.
 * Returns the mention string if valid, undefined otherwise.
 */
export function validateMention(raw: string | undefined): string | undefined {
  const mention = normalizeOptional(raw);
  if (!mention) return undefined;
  // Match <@123456789012345678> (user) or <@&123456789012345678> (role)
  if (/^<@!?\d{17,20}>$/.test(mention) || /^<@&\d{17,20}>$/.test(mention)) {
    return mention;
  }
  return undefined;
}

/**
 * Validate Slack channel name or ID format.
 * Accepts:
 *   - Channel ID: C or G followed by 8-11 uppercase alphanumeric chars (e.g. "C1234567890")
 *   - Channel name: optional # prefix, lowercase letters/numbers/hyphens/underscores (max 80 chars)
 * Rejects control characters, shell metacharacters, and path traversal sequences.
 * Returns the channel string if valid, undefined otherwise.
 */
export function validateSlackChannel(raw: string | undefined): string | undefined {
  const channel = normalizeOptional(raw);
  if (!channel) return undefined;
  // Channel ID: C or G followed by alphanumeric (e.g., C1234567890)
  if (/^[CG][A-Z0-9]{8,11}$/.test(channel)) return channel;
  // Channel name: optional # prefix, lowercase letters, numbers, hyphens, underscores (max 80 chars)
  if (/^#?[a-z0-9][a-z0-9_-]{0,79}$/.test(channel)) return channel;
  return undefined;
}

/**
 * Validate Slack username format.
 * Accepts alphanumeric characters, spaces, hyphens, underscores, periods, apostrophes (max 80 chars).
 * Rejects control characters, shell metacharacters, and path traversal sequences.
 * Returns the username string if valid, undefined otherwise.
 */
export function validateSlackUsername(raw: string | undefined): string | undefined {
  const username = normalizeOptional(raw);
  if (!username) return undefined;
  if (username.length > 80) return undefined;
  // Allow reasonable display names: letters, digits, spaces, hyphens, underscores, periods, apostrophes
  if (/^[a-zA-Z0-9][a-zA-Z0-9 _.'"-]{0,79}$/.test(username)) return username;
  return undefined;
}

/**
 * Validate Slack mention format.
 * Accepts: <@UXXXXXXXX> (user), <!channel>, <!here>, <!everyone>, <!subteam^SXXXXXXXXX> (user group).
 * Returns the mention string if valid, undefined otherwise.
 */
export function validateSlackMention(raw: string | undefined): string | undefined {
  const mention = normalizeOptional(raw);
  if (!mention) return undefined;
  // <@U...> user mention
  if (/^<@[UW][A-Z0-9]{8,11}>$/.test(mention)) return mention;
  // <!channel>, <!here>, <!everyone>
  if (/^<!(?:channel|here|everyone)>$/.test(mention)) return mention;
  // <!subteam^S...> user group
  if (/^<!subteam\^S[A-Z0-9]{8,11}>$/.test(mention)) return mention;
  return undefined;
}

/**
 * Parse a validated mention into allowed_mentions structure for Discord API.
 */
export function parseMentionAllowedMentions(
  mention: string | undefined,
): { users?: string[]; roles?: string[] } {
  if (!mention) return {};
  const userMatch = mention.match(/^<@!?(\d{17,20})>$/);
  if (userMatch) return { users: [userMatch[1]] };
  const roleMatch = mention.match(/^<@&(\d{17,20})>$/);
  if (roleMatch) return { roles: [roleMatch[1]] };
  return {};
}

/**
 * Build notification config from environment variables.
 * This enables zero-config notification setup - just set env vars in .zshrc.
 */
export function buildConfigFromEnv(): NotificationConfig | null {
  const config: NotificationConfig = { enabled: false };
  let hasAnyPlatform = false;

  const discordMention = validateMention(process.env.OMC_DISCORD_MENTION);

  // Discord Bot (token + channel)
  const discordBotToken = process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN;
  const discordChannel = process.env.OMC_DISCORD_NOTIFIER_CHANNEL;
  if (discordBotToken && discordChannel) {
    config["discord-bot"] = {
      enabled: true,
      botToken: discordBotToken,
      channelId: discordChannel,
      mention: discordMention,
    };
    hasAnyPlatform = true;
  }

  // Discord Webhook
  const discordWebhook = process.env.OMC_DISCORD_WEBHOOK_URL;
  if (discordWebhook) {
    config.discord = {
      enabled: true,
      webhookUrl: discordWebhook,
      mention: discordMention,
    };
    hasAnyPlatform = true;
  }

  // Telegram (support both OMC_TELEGRAM_BOT_TOKEN and OMC_TELEGRAM_NOTIFIER_BOT_TOKEN)
  const telegramToken =
    process.env.OMC_TELEGRAM_BOT_TOKEN ||
    process.env.OMC_TELEGRAM_NOTIFIER_BOT_TOKEN;
  const telegramChatId =
    process.env.OMC_TELEGRAM_CHAT_ID ||
    process.env.OMC_TELEGRAM_NOTIFIER_CHAT_ID ||
    process.env.OMC_TELEGRAM_NOTIFIER_UID;
  if (telegramToken && telegramChatId) {
    config.telegram = {
      enabled: true,
      botToken: telegramToken,
      chatId: telegramChatId,
    };
    hasAnyPlatform = true;
  }

  // Slack Webhook
  const slackWebhook = process.env.OMC_SLACK_WEBHOOK_URL;
  if (slackWebhook) {
    config.slack = {
      enabled: true,
      webhookUrl: slackWebhook,
      mention: validateSlackMention(process.env.OMC_SLACK_MENTION),
    };
    hasAnyPlatform = true;
  }

  // Slack Bot (app token + bot token + channel)
  const slackBotToken = process.env.OMC_SLACK_BOT_TOKEN;
  const slackBotChannel = process.env.OMC_SLACK_BOT_CHANNEL;
  if (slackBotToken && slackBotChannel) {
    config["slack-bot"] = {
      enabled: true,
      appToken: process.env.OMC_SLACK_APP_TOKEN,
      botToken: slackBotToken,
      channelId: slackBotChannel,
      mention: validateSlackMention(process.env.OMC_SLACK_MENTION),
    };
    hasAnyPlatform = true;
  }

  if (!hasAnyPlatform) return null;

  config.enabled = true;
  return config;
}

/**
 * Deep-merge env-derived platforms into file config.
 * Env fills missing platform blocks only; file config fields take precedence.
 * Mention values from env are applied to file-based Discord configs that lack one.
 */
function mergeEnvIntoFileConfig(
  fileConfig: NotificationConfig,
  envConfig: NotificationConfig,
): NotificationConfig {
  const merged = { ...fileConfig };

  // Merge discord-bot: if file doesn't have it but env does, add it
  if (!merged["discord-bot"] && envConfig["discord-bot"]) {
    merged["discord-bot"] = envConfig["discord-bot"];
  } else if (merged["discord-bot"] && envConfig["discord-bot"]) {
    // Fill missing fields from env (e.g., mention from env when file lacks it)
    merged["discord-bot"] = {
      ...merged["discord-bot"],
      botToken: merged["discord-bot"].botToken || envConfig["discord-bot"].botToken,
      channelId: merged["discord-bot"].channelId || envConfig["discord-bot"].channelId,
      mention:
        merged["discord-bot"].mention !== undefined
          ? validateMention(merged["discord-bot"].mention)
          : envConfig["discord-bot"].mention,
    };
  } else if (merged["discord-bot"]) {
    // Validate mention in existing file config
    merged["discord-bot"] = {
      ...merged["discord-bot"],
      mention: validateMention(merged["discord-bot"].mention),
    };
  }

  // Merge discord webhook: if file doesn't have it but env does, add it
  if (!merged.discord && envConfig.discord) {
    merged.discord = envConfig.discord;
  } else if (merged.discord && envConfig.discord) {
    merged.discord = {
      ...merged.discord,
      webhookUrl: merged.discord.webhookUrl || envConfig.discord.webhookUrl,
      mention:
        merged.discord.mention !== undefined
          ? validateMention(merged.discord.mention)
          : envConfig.discord.mention,
    };
  } else if (merged.discord) {
    // Validate mention in existing file config
    merged.discord = {
      ...merged.discord,
      mention: validateMention(merged.discord.mention),
    };
  }

  // Merge telegram
  if (!merged.telegram && envConfig.telegram) {
    merged.telegram = envConfig.telegram;
  }

  // Merge slack
  if (!merged.slack && envConfig.slack) {
    merged.slack = envConfig.slack;
  } else if (merged.slack && envConfig.slack) {
    merged.slack = {
      ...merged.slack,
      webhookUrl: merged.slack.webhookUrl || envConfig.slack.webhookUrl,
      mention:
        merged.slack.mention !== undefined
          ? validateSlackMention(merged.slack.mention)
          : envConfig.slack.mention,
    };
  } else if (merged.slack) {
    merged.slack = {
      ...merged.slack,
      mention: validateSlackMention(merged.slack.mention),
    };
  }

  // Merge slack-bot
  if (!merged["slack-bot"] && envConfig["slack-bot"]) {
    merged["slack-bot"] = envConfig["slack-bot"];
  } else if (merged["slack-bot"] && envConfig["slack-bot"]) {
    merged["slack-bot"] = {
      ...merged["slack-bot"],
      appToken: merged["slack-bot"].appToken || envConfig["slack-bot"].appToken,
      botToken: merged["slack-bot"].botToken || envConfig["slack-bot"].botToken,
      channelId: merged["slack-bot"].channelId || envConfig["slack-bot"].channelId,
      mention:
        merged["slack-bot"].mention !== undefined
          ? validateSlackMention(merged["slack-bot"].mention)
          : envConfig["slack-bot"].mention,
    };
  } else if (merged["slack-bot"]) {
    merged["slack-bot"] = {
      ...merged["slack-bot"],
      mention: validateSlackMention(merged["slack-bot"].mention),
    };
  }

  return merged;
}

/**
 * Apply hook config merge then env-var mention patching and platform merge.
 * Hook config event flags override event enabled/disabled (Priority 1).
 * Env platforms fill missing blocks (Priority 3).
 */
function applyHookAndEnvMerge(config: NotificationConfig): NotificationConfig {
  // Priority 1: Hook config event overrides
  const hookConfig = getHookConfig();
  let merged = config;
  if (hookConfig?.enabled && hookConfig.events) {
    merged = mergeHookConfigIntoNotificationConfig(hookConfig, merged);
  }
  return applyEnvMerge(merged);
}

/**
 * Apply env-var mention patching and platform merge to a notification config.
 * Shared logic used by both profile and default config resolution paths.
 */
function applyEnvMerge(config: NotificationConfig): NotificationConfig {
  // Deep-merge: env platforms fill missing blocks in file config
  const envConfig = buildConfigFromEnv();
  let merged = envConfig ? mergeEnvIntoFileConfig(config, envConfig) : config;

  // Apply env mention to any Discord config that still lacks one.
  // This must run after mergeEnvIntoFileConfig so that file-only discord
  // platforms (not present in env) also receive the env mention.
  const envMention = validateMention(process.env.OMC_DISCORD_MENTION);
  if (envMention) {
    if (merged["discord-bot"] && merged["discord-bot"].mention == null) {
      merged = { ...merged, "discord-bot": { ...merged["discord-bot"], mention: envMention } };
    }
    if (merged.discord && merged.discord.mention == null) {
      merged = { ...merged, discord: { ...merged.discord, mention: envMention } };
    }
  }

  // Apply env mention to any Slack config that still lacks one.
  const envSlackMention = validateSlackMention(process.env.OMC_SLACK_MENTION);
  if (envSlackMention) {
    if (merged.slack && merged.slack.mention == null) {
      merged = { ...merged, slack: { ...merged.slack, mention: envSlackMention } };
    }
    if (merged["slack-bot"] && merged["slack-bot"].mention == null) {
      merged = { ...merged, "slack-bot": { ...merged["slack-bot"], mention: envSlackMention } };
    }
  }

  return merged;
}

/** Valid verbosity level values */
const VALID_VERBOSITY_LEVELS: ReadonlySet<string> = new Set([
  "verbose",
  "agent",
  "session",
  "minimal",
]);

/** Session events allowed at minimal/session verbosity */
const SESSION_EVENTS: ReadonlySet<NotificationEvent> = new Set([
  "session-start",
  "session-end",
  "session-idle",
  // Approval requests gate a blocked pipeline; like ask-user-question they
  // must never be silently dropped by a coarse verbosity setting.
  "approval-request",
]);

/**
 * Get the effective verbosity level.
 *
 * Priority: OMC_NOTIFY_VERBOSITY env var > config.verbosity > "session" default.
 * Invalid env var values are ignored (fall back to config or default).
 */
export function getVerbosity(config: NotificationConfig): VerbosityLevel {
  const envValue = process.env.OMC_NOTIFY_VERBOSITY;
  if (envValue && VALID_VERBOSITY_LEVELS.has(envValue)) {
    return envValue as VerbosityLevel;
  }
  if (config.verbosity && VALID_VERBOSITY_LEVELS.has(config.verbosity)) {
    return config.verbosity;
  }
  return "session";
}

/**
 * Get the effective tmux tail line count.
 *
 * Priority: OMC_NOTIFY_TMUX_TAIL_LINES env var > config.tmuxTailLines > 15 default.
 * Invalid values are ignored (fall back to config or default).
 */
export function getTmuxTailLines(config: NotificationConfig): number {
  const envValue = parsePositiveInt(process.env.OMC_NOTIFY_TMUX_TAIL_LINES);
  if (envValue !== undefined) {
    return envValue;
  }

  const configValue = config.tmuxTailLines;
  if (typeof configValue === "number" && Number.isInteger(configValue) && configValue >= 1) {
    return configValue;
  }

  return DEFAULT_TMUX_TAIL_LINES;
}

/**
 * Check if an event is allowed by the given verbosity level.
 *
 * Level matrix:
 * - minimal: session-start, session-end, session-idle
 * - session: same as minimal (tmux tail handled separately)
 * - agent:   session events + agent-call
 * - verbose: all events
 */
export function isEventAllowedByVerbosity(
  verbosity: VerbosityLevel,
  event: NotificationEvent,
): boolean {
  switch (verbosity) {
    case "verbose":
      return true;
    case "agent":
      return SESSION_EVENTS.has(event) || event === "agent-call";
    case "session":
    case "minimal":
      return SESSION_EVENTS.has(event);
    default:
      return SESSION_EVENTS.has(event);
  }
}

/**
 * Check if tmux tail content should be included at the given verbosity level.
 *
 * Returns true for session, agent, verbose. Returns false for minimal.
 */
export function shouldIncludeTmuxTail(verbosity: VerbosityLevel): boolean {
  return verbosity !== "minimal";
}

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
 */
export function getNotificationConfig(profileName?: string): NotificationConfig | null {
  const raw = readRawConfig();
  const effectiveProfile = profileName || process.env.OMC_NOTIFY_PROFILE;

  // Priority 0: Named profile from notificationProfiles
  if (effectiveProfile && raw) {
    const profiles = raw.notificationProfiles as Record<string, NotificationConfig> | undefined;
    if (profiles && profiles[effectiveProfile]) {
      const profileConfig = profiles[effectiveProfile];
      if (typeof profileConfig.enabled !== "boolean") {
        return null;
      }
      return applyHookAndEnvMerge(profileConfig);
    }
    // Profile requested but not found — warn and fall through to default
    console.warn(
      `[notifications] Profile "${effectiveProfile}" not found, using default`,
    );
  }

  // Priority 2: Explicit notifications config in .omc-config.json
  if (raw) {
    const notifications = raw.notifications as NotificationConfig | undefined;
    if (notifications) {
      if (typeof notifications.enabled !== "boolean") {
        return null;
      }
      return applyHookAndEnvMerge(notifications);
    }
  }

  // Priority 2: Environment variables (zero-config)
  const envConfig = buildConfigFromEnv();
  if (envConfig) return envConfig;

  // Priority 3: Legacy stopHookCallbacks migration
  if (raw) {
    return migrateStopHookCallbacks(raw);
  }

  return null;
}

/**
 * Check if a platform is activated for this session.
 * Each platform requires its corresponding CLI flag:
 *   --telegram  -> OMC_TELEGRAM=1
 *   --discord   -> OMC_DISCORD=1
 *   --slack     -> OMC_SLACK=1
 *   --webhook   -> OMC_WEBHOOK=1
 */
function isPlatformActivated(platform: NotificationPlatform): boolean {
  if (platform === "telegram") return process.env.OMC_TELEGRAM === "1";
  if (platform === "discord" || platform === "discord-bot")
    return process.env.OMC_DISCORD === "1";
  if (platform === "slack" || platform === "slack-bot")
    return process.env.OMC_SLACK === "1";
  if (platform === "webhook") return process.env.OMC_WEBHOOK === "1";
  return false;
}

/**
 * Check if a specific event has any enabled platform.
 */
export function isEventEnabled(
  config: NotificationConfig,
  event: NotificationEvent,
): boolean {
  if (!config.enabled) return false;

  const eventConfig = config.events?.[event];

  // If event is explicitly disabled
  if (eventConfig && eventConfig.enabled === false) return false;

  // If event has no specific config, check if any top-level platform is enabled
  if (!eventConfig) {
    return !!(
      (isPlatformActivated("discord") && config.discord?.enabled) ||
      (isPlatformActivated("discord-bot") && config["discord-bot"]?.enabled) ||
      (isPlatformActivated("telegram") && config.telegram?.enabled) ||
      (isPlatformActivated("slack") && config.slack?.enabled) ||
      (isPlatformActivated("slack-bot") && config["slack-bot"]?.enabled) ||
      (isPlatformActivated("webhook") && config.webhook?.enabled)
    );
  }

  // Check event-specific platform overrides
  if (
    (isPlatformActivated("discord") && eventConfig.discord?.enabled) ||
    (isPlatformActivated("discord-bot") && eventConfig["discord-bot"]?.enabled) ||
    (isPlatformActivated("telegram") && eventConfig.telegram?.enabled) ||
    (isPlatformActivated("slack") && eventConfig.slack?.enabled) ||
    (isPlatformActivated("slack-bot") && eventConfig["slack-bot"]?.enabled) ||
    (isPlatformActivated("webhook") && eventConfig.webhook?.enabled)
  ) {
    return true;
  }

  // Fall back to top-level platforms
  return !!(
    (isPlatformActivated("discord") && config.discord?.enabled) ||
    (isPlatformActivated("discord-bot") && config["discord-bot"]?.enabled) ||
    (isPlatformActivated("telegram") && config.telegram?.enabled) ||
    (isPlatformActivated("slack") && config.slack?.enabled) ||
    (isPlatformActivated("slack-bot") && config["slack-bot"]?.enabled) ||
    (isPlatformActivated("webhook") && config.webhook?.enabled)
  );
}

/**
 * Get list of enabled platforms for an event.
 */
export function getEnabledPlatforms(
  config: NotificationConfig,
  event: NotificationEvent,
): NotificationPlatform[] {
  if (!config.enabled) return [];

  const platforms: NotificationPlatform[] = [];
  const eventConfig = config.events?.[event];

  // If event is explicitly disabled
  if (eventConfig && eventConfig.enabled === false) return [];

  const checkPlatform = (platform: NotificationPlatform) => {
    if (!isPlatformActivated(platform)) return;

    const eventPlatform =
      eventConfig?.[platform as keyof EventNotificationConfig];
    if (
      eventPlatform &&
      typeof eventPlatform === "object" &&
      "enabled" in eventPlatform
    ) {
      if ((eventPlatform as { enabled: boolean }).enabled) {
        platforms.push(platform);
      }
      return; // Event-level config overrides top-level
    }

    // Top-level default
    const topLevel = config[platform as keyof NotificationConfig];
    if (
      topLevel &&
      typeof topLevel === "object" &&
      "enabled" in topLevel &&
      (topLevel as { enabled: boolean }).enabled
    ) {
      platforms.push(platform);
    }
  };

  checkPlatform("discord");
  checkPlatform("discord-bot");
  checkPlatform("telegram");
  checkPlatform("slack");
  checkPlatform("slack-bot");
  checkPlatform("webhook");

  return platforms;
}

/**
 * Events checked when resolving reply-capable platform config.
 * Order matters for deterministic fallback when only event-level config exists.
 */
// "session-stop" is a legacy config key only: it is read here, never emitted.
const REPLY_PLATFORM_EVENTS: (NotificationEvent | "session-stop")[] = [
  "session-start",
  "ask-user-question",
  "session-stop",
  "session-idle",
  "session-end",
];

/**
 * Resolve the effective enabled platform config for reply-listener bootstrap.
 *
 * Priority:
 * 1) Top-level platform config when enabled
 * 2) First enabled event-level platform config (deterministic event order)
 */
function getEnabledReplyPlatformConfig<T extends { enabled: boolean }>(
  config: NotificationConfig,
  platform: "discord-bot" | "telegram" | "slack-bot",
): T | undefined {
  const topLevel = config[platform] as T | undefined;
  if (topLevel?.enabled) {
    return topLevel;
  }

  for (const event of REPLY_PLATFORM_EVENTS) {
    const eventConfig = config.events?.[event];
    const eventPlatform =
      eventConfig?.[platform as keyof EventNotificationConfig];

    if (
      eventPlatform &&
      typeof eventPlatform === "object" &&
      "enabled" in eventPlatform &&
      (eventPlatform as { enabled: boolean }).enabled
    ) {
      return eventPlatform as T;
    }
  }

  return undefined;
}

/**
 * Resolve bot credentials used by the reply listener daemon.
 * Supports both top-level and event-level platform configs.
 */
export function getReplyListenerPlatformConfig(
  config: NotificationConfig | null,
): {
  telegramBotToken?: string;
  telegramChatId?: string;
  discordBotToken?: string;
  discordChannelId?: string;
  discordMention?: string;
  slackAppToken?: string;
  slackBotToken?: string;
  slackChannelId?: string;
} {
  if (!config) return {};

  const telegramConfig =
    getEnabledReplyPlatformConfig<TelegramNotificationConfig>(
      config,
      "telegram",
    );
  const discordBotConfig =
    getEnabledReplyPlatformConfig<DiscordBotNotificationConfig>(
      config,
      "discord-bot",
    );
  const slackBotConfig =
    getEnabledReplyPlatformConfig<SlackBotNotificationConfig>(
      config,
      "slack-bot",
    );

  return {
    telegramBotToken: telegramConfig?.botToken || config.telegram?.botToken,
    telegramChatId: telegramConfig?.chatId || config.telegram?.chatId,
    discordBotToken:
      discordBotConfig?.botToken || config["discord-bot"]?.botToken,
    discordChannelId:
      discordBotConfig?.channelId || config["discord-bot"]?.channelId,
    discordMention:
      discordBotConfig?.mention || config["discord-bot"]?.mention,
    slackAppToken:
      slackBotConfig?.appToken || config["slack-bot"]?.appToken,
    slackBotToken:
      slackBotConfig?.botToken || config["slack-bot"]?.botToken,
    slackChannelId:
      slackBotConfig?.channelId || config["slack-bot"]?.channelId,
  };
}

/**
 * Parse Slack user IDs from environment variable or config array.
 * Slack user IDs match pattern U or W followed by alphanumeric chars (e.g. U12345678, W0123ABCDE).
 * Returns empty array if neither is valid.
 */
function parseSlackUserIds(
  envValue: string | undefined,
  configValue: unknown,
): string[] {
  // Try env var first (comma-separated list)
  if (envValue) {
    const ids = envValue
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^[UW][A-Z0-9]{8,11}$/.test(id));
    if (ids.length > 0) return ids;
  }

  // Try config array
  if (Array.isArray(configValue)) {
    const ids = configValue
      .filter((id) => typeof id === "string" && /^[UW][A-Z0-9]{8,11}$/.test(id));
    if (ids.length > 0) return ids;
  }

  return [];
}

/**
 * Parse Discord user IDs from environment variable or config array.
 * Returns empty array if neither is valid.
 */
function parseDiscordUserIds(
  envValue: string | undefined,
  configValue: unknown,
): string[] {
  // Try env var first (comma-separated list)
  if (envValue) {
    const ids = envValue
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^\d{17,20}$/.test(id));
    if (ids.length > 0) return ids;
  }

  // Try config array
  if (Array.isArray(configValue)) {
    const ids = configValue
      .filter((id) => typeof id === "string" && /^\d{17,20}$/.test(id));
    if (ids.length > 0) return ids;
  }

  return [];
}

/** Parse an integer from a string, returning undefined for invalid/empty input. */
/**
 * Parse a positive integer from an environment variable or a config value.
 *
 * parseInt stops at the first character it cannot read, so "1e3" would silently
 * become 1 and "12abc" 12. The whole string must be a plain positive integer.
 *
 * Zero and negatives are rejected because both consumers treat them as degenerate
 * rather than as "unset": pollIntervalMs feeds setTimeout, where 0 polls in a tight
 * loop, and rateLimitPerMinute feeds a `timestamps.length >= maxPerMinute` check,
 * where 0 is always true and silently drops every reply.
 */
function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Get reply injection configuration.
 *
 * Returns null when:
 * - Reply listening is disabled
 * - No reply-capable bot platform (discord-bot or telegram) is configured
 * - Notifications are globally disabled
 *
 * Reads from .omc-config.json notifications.reply section.
 * Environment variables override config file values:
 * - OMC_REPLY_ENABLED: enable reply listening (default: false)
 * - OMC_REPLY_POLL_INTERVAL_MS: polling interval in ms (default: 3000)
 * - OMC_REPLY_RATE_LIMIT: max messages per minute (default: 10)
 * - OMC_REPLY_DISCORD_USER_IDS: comma-separated authorized Discord user IDs
 * - OMC_REPLY_INCLUDE_PREFIX: include visual prefix (default: true)
 *
 * SECURITY: Logs warning when Discord bot is enabled but authorizedDiscordUserIds is empty.
 */
export function getReplyConfig(): import("./types.js").ReplyConfig | null {
  const notifConfig = getNotificationConfig();
  if (!notifConfig?.enabled) return null;

  // Check if any reply-capable platform (discord-bot, telegram, or slack-bot) is enabled.
  // Supports event-level platform config (not just top-level defaults).
  const hasDiscordBot = !!getEnabledReplyPlatformConfig<DiscordBotNotificationConfig>(
    notifConfig,
    "discord-bot",
  );
  const hasTelegram = !!getEnabledReplyPlatformConfig<TelegramNotificationConfig>(
    notifConfig,
    "telegram",
  );
  const hasSlackBot = !!getEnabledReplyPlatformConfig<SlackBotNotificationConfig>(
    notifConfig,
    "slack-bot",
  );
  if (!hasDiscordBot && !hasTelegram && !hasSlackBot) return null;

  // Read reply-specific config
  const raw = readRawConfig();
  const replyRaw = (raw?.notifications as any)?.reply;

  const enabled = process.env.OMC_REPLY_ENABLED === "true" || replyRaw?.enabled === true;
  if (!enabled) return null;

  const authorizedDiscordUserIds = parseDiscordUserIds(
    process.env.OMC_REPLY_DISCORD_USER_IDS,
    replyRaw?.authorizedDiscordUserIds,
  );

  // SECURITY: If Discord bot is enabled but no authorized user IDs, log warning
  if (hasDiscordBot && authorizedDiscordUserIds.length === 0) {
    console.warn(
      "[notifications] Discord reply listening disabled: authorizedDiscordUserIds is empty. " +
      "Set OMC_REPLY_DISCORD_USER_IDS or add to .omc-config.json notifications.reply.authorizedDiscordUserIds"
    );
  }

  const authorizedSlackUserIds = parseSlackUserIds(
    process.env.OMC_REPLY_SLACK_USER_IDS,
    replyRaw?.authorizedSlackUserIds,
  );

  return {
    enabled: true,
    pollIntervalMs:
      parsePositiveInt(process.env.OMC_REPLY_POLL_INTERVAL_MS) ??
      parsePositiveInt(replyRaw?.pollIntervalMs) ??
      3000,
    maxMessageLength: replyRaw?.maxMessageLength ?? 500,
    rateLimitPerMinute:
      parsePositiveInt(process.env.OMC_REPLY_RATE_LIMIT) ??
      parsePositiveInt(replyRaw?.rateLimitPerMinute) ??
      10,
    includePrefix: process.env.OMC_REPLY_INCLUDE_PREFIX !== "false" && (replyRaw?.includePrefix !== false),
    authorizedDiscordUserIds,
    authorizedSlackUserIds,
  };
}

// ============================================================================
// CUSTOM INTEGRATION CONFIG (Added for Notification Refactor)
// ============================================================================

import type {
  CustomIntegration,
  CustomIntegrationsConfig,
} from "./types.js";
import { validateCustomIntegration, checkDuplicateIds } from "./validation.js";

const LEGACY_OPENCLAW_CONFIG = join(getClaudeConfigDir(), "omc_config.openclaw.json");

/**
 * Detect if legacy OpenClaw configuration exists.
 */
export function detectLegacyOpenClawConfig(): boolean {
  return existsSync(LEGACY_OPENCLAW_CONFIG);
}

/**
 * Read and migrate legacy OpenClaw config to new custom integration format.
 */
export function migrateLegacyOpenClawConfig(): CustomIntegration | null {
  if (!existsSync(LEGACY_OPENCLAW_CONFIG)) return null;

  try {
    const legacy = JSON.parse(readFileSync(LEGACY_OPENCLAW_CONFIG, "utf-8"));
    
    // Get first gateway (legacy format supported multiple, we take the first)
    const gateways = legacy.gateways as Record<string, any> | undefined;
    if (!gateways || Object.keys(gateways).length === 0) return null;
    
    const gateway = Object.values(gateways)[0];
    const gatewayName = Object.keys(gateways)[0];
    
    // Get enabled hooks as events
    const hooks = legacy.hooks as Record<string, any> | undefined;
    const events: string[] = [];
    if (hooks) {
      for (const [hookName, hookConfig] of Object.entries(hooks)) {
        if ((hookConfig as any)?.enabled) {
          // Normalize hook name to event name
          const eventName = hookName.replace(/([A-Z])/g, '-$1').toLowerCase();
          events.push(eventName);
        }
      }
    }

    const integration: CustomIntegration = {
      id: `migrated-${gatewayName}`,
      type: "webhook",
      preset: "openclaw",
      enabled: legacy.enabled !== false,
      config: {
        url: gateway.url || "",
        method: (gateway.method as any) || "POST",
        headers: gateway.headers || { "Content-Type": "application/json" },
        bodyTemplate: JSON.stringify({
          event: "{{event}}",
          instruction: "Session {{sessionId}} {{event}}",
          timestamp: "{{timestamp}}",
          context: {
            projectPath: "{{projectPath}}",
            projectName: "{{projectName}}",
            sessionId: "{{sessionId}}"
          }
        }, null, 2),
        timeout: gateway.timeout || 10000,
      },
      events: events as any,
    };

    return integration;
  } catch {
    return null;
  }
}

/**
 * Read custom integrations configuration from .omc-config.json.
 */
export function getCustomIntegrationsConfig(): CustomIntegrationsConfig | null {
  const raw = readRawConfig();
  if (!raw) return null;

  const customIntegrations = raw.customIntegrations as CustomIntegrationsConfig | undefined;
  if (!customIntegrations || typeof customIntegrations !== 'object' || Array.isArray(customIntegrations)) return null;
  if (customIntegrations.integrations !== undefined && !Array.isArray(customIntegrations.integrations)) return null;

  // Validate and filter out invalid integrations
  const validIntegrations: CustomIntegration[] = [];
  for (const rawIntegration of customIntegrations.integrations || []) {
    let integration = rawIntegration;
    if (integration && typeof integration === 'object' && !Array.isArray(integration) &&
        integration.config && typeof integration.config === 'object' && !Array.isArray(integration.config) &&
        integration.config.timeout === undefined && ['webhook', 'cli'].includes(integration.type)) {
      // Preserve omitted-timeout compatibility with the documented setup defaults.
      integration = { ...integration, config: { ...integration.config,
        timeout: integration.type === 'webhook' ? 10000 : 5000 } };
    }
    const result = validateCustomIntegration(integration);
    if (result.valid) {
      validIntegrations.push(integration);
    } else {
      console.warn(
        `[notifications] Invalid custom integration "${typeof integration?.id === 'string' ? integration.id : 'unknown'}": ${result.errors.join(", ")}`
      );
    }
  }

  // Check for duplicate IDs
  const duplicates = checkDuplicateIds(validIntegrations);
  if (duplicates.length > 0) {
    console.warn(
      `[notifications] Duplicate custom integration IDs found: ${duplicates.join(", ")}`
    );
  }

  return {
    enabled: customIntegrations.enabled !== false,
    integrations: validIntegrations,
  };
}

/**
 * Get all custom integrations enabled for a specific event.
 */
export function getCustomIntegrationsForEvent(
  event: string
): CustomIntegration[] {
  const config = getCustomIntegrationsConfig();
  if (!config?.enabled) return [];

  return config.integrations.filter(
    (i) => i.enabled && i.events.includes(event as any)
  );
}

/**
 * Check if custom integrations are enabled (globally or for a specific event).
 */
export function hasCustomIntegrationsEnabled(event?: string): boolean {
  const config = getCustomIntegrationsConfig();
  if (!config?.enabled) return false;
  if (!event) return config.integrations.some((i) => i.enabled);
  return config.integrations.some(
    (i) => i.enabled && i.events.includes(event as any)
  );
}
