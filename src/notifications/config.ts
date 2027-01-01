/**
 * Notification Configuration Reader
 *
 * Reads notification config from .omc-config.json and provides
 * backward compatibility with the old stopHookCallbacks format.
 */

import { readFileSync, existsSync } from "fs";
import { join } from "path";
import { getClaudeConfigDir } from "../utils/config-dir.js";
import { parseReplyRoutes } from "./inbound-router.js";
import { markRoomRoutes, parseRooms } from "./room-events.js";
import { parseXReplyConfig } from "./x-poll.js";
import { isAdapterActivated, platformAdapter, platformAdapters } from "./platforms/registry.js";
import type {
  FeishuNotificationConfig,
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
import { parseChatRef, type FollowThroughPolicy } from "../features/commitments/store.js";
import {
  getHookConfig,
  mergeHookConfigIntoNotificationConfig,
} from "./hook-config.js";
import { secretsEnvironment } from "./secrets-helper.js";
import { outboxEnabled } from "./outbox.js";

const DEFAULT_TMUX_TAIL_LINES = 15;

/** The path is resolved on each call, so it follows CLAUDE_CONFIG_DIR as the process has it then. */
function configFilePath(): string {
  return join(getClaudeConfigDir(), ".omc-config.json");
}

/**
 * Read raw config from .omc-config.json
 */
function readRawConfig(): Record<string, unknown> | null {
  const file = configFilePath();
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf-8"));
  } catch {
    return null;
  }
}

/** The names of the profiles in notificationProfiles, in file order. Empty when the file has none. */
export function notificationProfileNames(): string[] {
  const profiles = readRawConfig()?.notificationProfiles;
  return typeof profiles === "object" && profiles !== null && !Array.isArray(profiles) ? Object.keys(profiles) : [];
}

/**
 * Whether the notifications file passes JSON.parse, the way the sender reads it: a file that does not is read as if it had no sections.
 * A missing file passes. A file that cannot be read passes too, since it has no text to fail; its read problem is reported elsewhere.
 */
export function notificationsFileIsJson(): boolean {
  const file = configFilePath();
  if (!existsSync(file)) return true;
  try {
    JSON.parse(readFileSync(file, "utf-8"));
    return true;
  } catch (error) {
    return !(error instanceof SyntaxError);
  }
}

/** The legacy tagList of a stopHookCallbacks block, kept on the migrated platform config so the send still tags it. */
function legacyTagList(block: Record<string, unknown>): { tagList?: string[] } {
  return Array.isArray(block.tagList)
    ? { tagList: block.tagList.filter((tag): tag is string => typeof tag === "string") }
    : {};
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
      ...legacyTagList(telegram),
    };
    config.telegram = telegramConfig;
  }

  // Migrate Discord config
  const discord = callbacks.discord as Record<string, unknown> | undefined;
  if (discord?.enabled) {
    const discordConfig: DiscordNotificationConfig = {
      enabled: true,
      webhookUrl: (discord.webhookUrl as string) || "",
      ...legacyTagList(discord),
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
 * Parse Feishu / Lark open IDs (ou_...) from a comma-separated environment variable.
 * Returns an empty array when nothing valid is listed; an empty list rejects every sender.
 */
function parseFeishuOpenIds(envValue: string | undefined): string[] {
  if (!envValue) return [];
  return envValue
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^ou_[A-Za-z0-9]+$/.test(id));
}

/** Settings problems already printed by this process: the config is read on every call, so each problem is printed once. */
const reportedSettingProblems = new Set<string>();

function reportSettingProblem(problem: string): void {
  if (reportedSettingProblems.has(problem)) return;
  reportedSettingProblems.add(problem);
  console.warn(`[notifications] ${problem}`);
}

/**
 * The Feishu open ids of a config value. Only an array of strings is read: any other value admits nobody and is reported once.
 */
function feishuOpenIdsOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value) && value.every((id): id is string => typeof id === "string")) {
    return value.filter((id) => id !== "");
  }
  reportSettingProblem("authorizedOpenIds of a Feishu notification block must be a JSON array of strings; no Feishu sender is admitted from it");
  return [];
}

/** Feishu domain from OMC_FEISHU_DOMAIN: "lark" selects open.larksuite.com, anything else open.feishu.cn. */
function parseFeishuDomain(envValue: string | undefined): "feishu" | "lark" {
  return envValue?.trim() === "lark" ? "lark" : "feishu";
}

/**
 * Build notification config from environment variables.
 * This enables zero-config notification setup - just set env vars in .zshrc.
 */
export function buildConfigFromEnv(env: NodeJS.ProcessEnv = process.env): NotificationConfig | null {
  const config: NotificationConfig = { enabled: false };
  let hasAnyPlatform = false;

  const discordMention = validateMention(env.OMC_DISCORD_MENTION);

  // Discord Bot (token + channel)
  const discordBotToken = env.OMC_DISCORD_NOTIFIER_BOT_TOKEN;
  const discordChannel = env.OMC_DISCORD_NOTIFIER_CHANNEL;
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
  const discordWebhook = env.OMC_DISCORD_WEBHOOK_URL;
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
    env.OMC_TELEGRAM_BOT_TOKEN ||
    env.OMC_TELEGRAM_NOTIFIER_BOT_TOKEN;
  const telegramChatId = telegramChatIdFromEnv(env);
  if (telegramToken && telegramChatId) {
    config.telegram = {
      enabled: true,
      botToken: telegramToken,
      chatId: telegramChatId,
    };
    hasAnyPlatform = true;
  }

  // Slack Webhook
  const slackWebhook = env.OMC_SLACK_WEBHOOK_URL;
  if (slackWebhook) {
    config.slack = {
      enabled: true,
      webhookUrl: slackWebhook,
      mention: validateSlackMention(env.OMC_SLACK_MENTION),
    };
    hasAnyPlatform = true;
  }

  // Slack Bot (app token + bot token + channel)
  const slackBotToken = env.OMC_SLACK_BOT_TOKEN;
  const slackBotChannel = env.OMC_SLACK_BOT_CHANNEL;
  if (slackBotToken && slackBotChannel) {
    config["slack-bot"] = {
      enabled: true,
      appToken: env.OMC_SLACK_APP_TOKEN,
      botToken: slackBotToken,
      channelId: slackBotChannel,
      mention: validateSlackMention(env.OMC_SLACK_MENTION),
    };
    hasAnyPlatform = true;
  }

  // Feishu / Lark (app credentials + group chat). The switch is OMC_FEISHU=1, checked by isPlatformActivated.
  const feishuAppId = env.OMC_FEISHU_APP_ID;
  const feishuAppSecret = env.OMC_FEISHU_APP_SECRET;
  const feishuChatId = env.OMC_FEISHU_CHAT_ID;
  if (env.OMC_FEISHU === "1" && feishuAppId && feishuAppSecret && feishuChatId) {
    config.feishu = {
      enabled: true,
      appId: feishuAppId,
      appSecret: feishuAppSecret,
      chatId: feishuChatId,
      domain: parseFeishuDomain(env.OMC_FEISHU_DOMAIN),
      authorizedOpenIds: parseFeishuOpenIds(env.OMC_FEISHU_AUTHORIZED_OPEN_IDS),
    };
    hasAnyPlatform = true;
  }

  // A chat adapter is switched on by OMC_<ID>=1 and reads its own settings, so the switch alone is a configuration.
  if (platformAdapters().some((adapter) => isAdapterActivated(adapter.id))) hasAnyPlatform = true;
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
  envConfig: Partial<NotificationConfig>,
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

  // Feishu: env supplies the whole block when the file has none
  if (!merged.feishu && envConfig.feishu) {
    merged.feishu = envConfig.feishu;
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
function applyHookAndEnvMerge(config: NotificationConfig, env: NodeJS.ProcessEnv): NotificationConfig {
  // Priority 1: Hook config event overrides
  const hookConfig = getHookConfig();
  let merged = config;
  if (hookConfig?.enabled && hookConfig.events) {
    merged = mergeHookConfigIntoNotificationConfig(hookConfig, merged);
  }
  return applyEnvMerge(merged, env);
}

/**
 * Fills the blank fields of a platform block the file already has from the env, one field at a time. buildConfigFromEnv
 * builds a block only when every required value is set, so a value that completes a file block (a token from the secrets
 * helper while the channel sits in the file) would otherwise be lost. File values keep precedence.
 */
function fillFileBlocksFromEnv(config: NotificationConfig, env: NodeJS.ProcessEnv): NotificationConfig {
  let merged = config;
  if (merged["discord-bot"]) {
    merged = {
      ...merged,
      "discord-bot": {
        ...merged["discord-bot"],
        botToken: merged["discord-bot"].botToken || env.OMC_DISCORD_NOTIFIER_BOT_TOKEN,
        channelId: merged["discord-bot"].channelId || env.OMC_DISCORD_NOTIFIER_CHANNEL,
      },
    };
  }
  if (merged.telegram) {
    // botToken and chatId are required strings in the type, so a value the env lacks keeps the file's value (??).
    const botToken = merged.telegram.botToken || env.OMC_TELEGRAM_BOT_TOKEN || env.OMC_TELEGRAM_NOTIFIER_BOT_TOKEN;
    const chatId =
      merged.telegram.chatId || env.OMC_TELEGRAM_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_UID;
    merged = {
      ...merged,
      telegram: { ...merged.telegram, botToken: botToken ?? merged.telegram.botToken, chatId: chatId ?? merged.telegram.chatId },
    };
  }
  if (merged["slack-bot"]) {
    merged = {
      ...merged,
      "slack-bot": {
        ...merged["slack-bot"],
        appToken: merged["slack-bot"].appToken || env.OMC_SLACK_APP_TOKEN,
        botToken: merged["slack-bot"].botToken || env.OMC_SLACK_BOT_TOKEN,
        channelId: merged["slack-bot"].channelId || env.OMC_SLACK_BOT_CHANNEL,
      },
    };
  }
  if (merged.feishu && env.OMC_FEISHU === "1") {
    merged = {
      ...merged,
      feishu: {
        ...merged.feishu,
        appId: merged.feishu.appId || env.OMC_FEISHU_APP_ID,
        appSecret: merged.feishu.appSecret || env.OMC_FEISHU_APP_SECRET,
        chatId: merged.feishu.chatId || env.OMC_FEISHU_CHAT_ID,
      },
    };
  }
  return merged;
}

/**
 * Apply env-var mention patching and platform merge to a notification config.
 * Shared logic used by both profile and default config resolution paths.
 */
function applyEnvMerge(config: NotificationConfig, env: NodeJS.ProcessEnv): NotificationConfig {
  // Deep-merge: env platforms fill missing blocks in file config
  const envConfig = buildConfigFromEnv(env);
  let merged = fillFileBlocksFromEnv(config, env);
  if (envConfig) {
    merged = mergeEnvIntoFileConfig(merged, envConfig);
  } else {
    // Without env platforms, file Discord mentions are still validated; Slack mentions keep their previous handling.
    if (merged["discord-bot"]) {
      merged = { ...merged, "discord-bot": { ...merged["discord-bot"], mention: validateMention(merged["discord-bot"].mention) } };
    }
    if (merged.discord) {
      merged = { ...merged, discord: { ...merged.discord, mention: validateMention(merged.discord.mention) } };
    }
  }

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
  // An escalation is raised on purpose (omc escalate) and must reach the user at any verbosity.
  "escalation",
  // An open question waits for a person's answer; like approval requests it is never dropped by verbosity.
  "human-ask",
  // A scheduled script's output is the reason the job exists; never dropped by verbosity.
  "cron-output",
  // Like approval requests: sent only when the agent-stuck event is explicitly enabled, so it is never dropped by verbosity.
  "agent-stuck",
  // Like agent-stuck: sent only when the session-stop event is explicitly enabled, so it is never dropped by verbosity.
  "session-stop",
  // Like session-stop: sent only when the turn-failed event is explicitly enabled, so it is never dropped by verbosity.
  "turn-failed",
  // Script messages are sent on purpose by omc notify send; a coarse verbosity must not drop them.
  "script-message",
]);

/** Compaction events: switched on by isCompactionEventSwitchedOn, never by a verbosity level */
const COMPACTION_EVENTS: ReadonlySet<NotificationEvent> = new Set(["compact-start"]);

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
 * Events sent by `omc event-watch`. The daemon is switched on on purpose, so
 * these pass every verbosity level.
 */
const EVENT_WATCH_EVENTS: ReadonlySet<NotificationEvent> = new Set<NotificationEvent>([
  "git-commit",
  "git-branch",
  "tmux-stale",
  "tmux-keyword",
  "github-pr",
  "github-run",
  "github-status",
  "ws-event",
  "deploy-drift",
]);

/** True for the events sent by `omc event-watch`: they take no chat reply and no pane. */
export function isEventWatchEvent(event: NotificationEvent): boolean {
  return EVENT_WATCH_EVENTS.has(event);
}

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
export function isEventAllowedByVerbosity(
  verbosity: VerbosityLevel,
  event: NotificationEvent,
): boolean {
  if (COMPACTION_EVENTS.has(event)) return false;
  if (EVENT_WATCH_EVENTS.has(event)) return true;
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
 * Whether a compaction notice is switched on: OMC_NOTIFY_COMPACTION=1, or events.<event>.enabled in the
 * notification config. Off by default. Hooks call this before they spawn the notification child, so with
 * the switch off nothing is spawned.
 */
export function isCompactionEventSwitchedOn(
  config: NotificationConfig | null,
  event: NotificationEvent,
): boolean {
  if (!COMPACTION_EVENTS.has(event) || !config?.enabled) return false;
  return process.env.OMC_NOTIFY_COMPACTION === "1" || config.events?.[event]?.enabled === true;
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
 * Environment a session-end process needs to deliver and record a notification: the outbox and ledger switches and,
 * with the outbox on, the variables that any configured webhook names in secretEnv.
 */
export function deliveryEnvironmentKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  const switches = ["OMC_NOTIFY_OUTBOX", "OMC_EVENT_LEDGER"];
  if (!outboxEnabled(env)) return switches;
  const raw = readRawConfig();
  const profiles = (raw?.notificationProfiles ?? {}) as Record<string, NotificationConfig | undefined>;
  const configs = [raw?.notifications as NotificationConfig | undefined, ...Object.values(profiles)];
  const secretNames = configs
    .flatMap((config) => [config?.webhook, ...Object.values(config?.events ?? {}).map((event) => event?.webhook)])
    .flatMap((webhook) => (typeof webhook?.secretEnv === "string" ? [webhook.secretEnv] : []));
  return [...switches, ...secretNames];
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
 * @param environment - Where the platform secrets come from. The default adds the secrets helper, which starts a program
 *   when OMC_SECRETS_HELPER=1; a caller that must start no program passes the process environment.
 * @param options - `quiet` drops the warning for a profile that is not found; the config is the same either way.
 */
export function getNotificationConfig(
  profileName?: string,
  environment: () => NodeJS.ProcessEnv = secretsEnvironment,
  options: { quiet?: boolean } = {},
): NotificationConfig | null {
  const raw = readRawConfig();
  const effectiveProfile = profileName || process.env.OMC_NOTIFY_PROFILE;
  // Platform secrets come from the process environment, plus the secrets helper when OMC_SECRETS_HELPER=1. The helper
  // runs only once a path below needs the environment, so an invalid config returns before it.

  // Priority 0: Named profile from notificationProfiles
  if (effectiveProfile && raw) {
    const profiles = raw.notificationProfiles as Record<string, NotificationConfig> | undefined;
    if (profiles && profiles[effectiveProfile]) {
      const profileConfig = profiles[effectiveProfile];
      if (typeof profileConfig.enabled !== "boolean") {
        return null;
      }
      return applyHookAndEnvMerge(profileConfig, environment());
    }
    // Profile requested but not found — warn and fall through to default
    if (!options.quiet) {
      console.warn(
        `[notifications] Profile "${effectiveProfile}" not found, using default`,
      );
    }
  }

  return defaultNotificationConfig(raw, environment);
}

/**
 * The default configuration, without OMC_NOTIFY_PROFILE and the named profiles: the `notifications` section of
 * .omc-config.json, else the environment, else the migrated stopHookCallbacks.
 */
export function getDefaultNotificationConfig(
  environment: () => NodeJS.ProcessEnv = secretsEnvironment,
): NotificationConfig | null {
  return defaultNotificationConfig(readRawConfig(), environment);
}

function defaultNotificationConfig(
  raw: Record<string, unknown> | null,
  environment: () => NodeJS.ProcessEnv,
): NotificationConfig | null {
  // Priority 2: Explicit notifications config in .omc-config.json
  if (raw) {
    const notifications = raw.notifications as NotificationConfig | undefined;
    if (notifications) {
      if (typeof notifications.enabled !== "boolean") {
        return null;
      }
      return applyHookAndEnvMerge(notifications, environment());
    }
  }

  // Priority 2: Environment variables (zero-config)
  const envConfig = buildConfigFromEnv(environment());
  // A chat adapter switch alone adds no platform block (its settings are read by the adapter), so it must not hide
  // a legacy stopHookCallbacks migration that has one.
  const envHasPlatformBlock = envConfig !== null && Object.keys(envConfig).some((key) => key !== "enabled");

  // Priority 3: Legacy stopHookCallbacks migration
  const migrated = raw ? migrateStopHookCallbacks(raw) : null;
  if (envConfig && (envHasPlatformBlock || !migrated)) return envConfig;
  return migrated;
}

/**
 * The raw `escalation` section of .omc-config.json (same file as `notifications`), or undefined when absent.
 * Validation and defaults live in escalation.ts (getEscalationSettings).
 */
export function getEscalationSection(): unknown {
  return readRawConfig()?.escalation;
}

/**
 * The discord-bot token that a scheduled job reads from .omc-config.json. The job starts with an empty environment, so only the
 * `notifications` section reaches it, and getNotificationConfig gives no config for a section without a boolean `enabled`.
 */
export function getFileDiscordBotToken(): string | undefined {
  const notifications = readRawConfig()?.notifications as NotificationConfig | undefined;
  if (typeof notifications?.enabled !== "boolean") return undefined;
  return notifications["discord-bot"]?.botToken || undefined;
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
  if (platform === "feishu") return process.env.OMC_FEISHU === "1";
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

  // Same platform resolution as getEnabledPlatforms, so an event-level
  // `enabled: false` on a platform overrides the top-level default.
  return getEnabledPlatforms(config, event).length > 0;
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
  checkPlatform("feishu");
  checkPlatform("webhook");

  // A chat adapter needs only its OMC_<ID>=1 switch to send: no platform block is read here. The top-level enabled gate
  // above and an event with enabled: false still turn the adapters off.
  if (eventConfig?.enabled !== false) {
    for (const adapter of platformAdapters()) {
      if (isAdapterActivated(adapter.id)) platforms.push(adapter.id);
    }
  }

  return platforms;
}

/**
 * Events checked when resolving reply-capable platform config.
 * Order matters for deterministic fallback when only event-level config exists.
 */
const REPLY_PLATFORM_EVENTS: NotificationEvent[] = [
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
  platform: "discord-bot" | "telegram" | "slack-bot" | "feishu",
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
  feishuAppId?: string;
  feishuAppSecret?: string;
  feishuChatId?: string;
  feishuDomain?: "feishu" | "lark";
  authorizedFeishuOpenIds?: string[];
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

  // Feishu is replied to only with OMC_FEISHU=1 (the same switch as sending)
  const feishuConfig = isPlatformActivated("feishu")
    ? getEnabledReplyPlatformConfig<FeishuNotificationConfig>(config, "feishu")
    : undefined;

  return {
    feishuAppId: feishuConfig?.appId,
    feishuAppSecret: feishuConfig?.appSecret,
    feishuChatId: feishuConfig?.chatId,
    feishuDomain: feishuConfig?.domain,
    authorizedFeishuOpenIds: feishuConfig === undefined ? undefined : feishuOpenIdsOf(feishuConfig.authorizedOpenIds),
    // Top-level fallbacks apply only when a platform resolved to an enabled config;
    // a disabled platform must not hand out its credentials.
    telegramBotToken: telegramConfig
      ? telegramConfig.botToken || config.telegram?.botToken
      : undefined,
    telegramChatId: telegramConfig
      ? telegramConfig.chatId || config.telegram?.chatId
      : undefined,
    discordBotToken: discordBotConfig
      ? discordBotConfig.botToken || config["discord-bot"]?.botToken
      : undefined,
    discordChannelId: discordBotConfig
      ? discordBotConfig.channelId || config["discord-bot"]?.channelId
      : undefined,
    discordMention: discordBotConfig
      ? discordBotConfig.mention || config["discord-bot"]?.mention
      : undefined,
    slackAppToken: slackBotConfig
      ? slackBotConfig.appToken || config["slack-bot"]?.appToken
      : undefined,
    slackBotToken: slackBotConfig
      ? slackBotConfig.botToken || config["slack-bot"]?.botToken
      : undefined,
    slackChannelId: slackBotConfig
      ? slackBotConfig.channelId || config["slack-bot"]?.channelId
      : undefined,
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
  } else if (configValue !== undefined) {
    reportSettingProblem("notifications.reply.authorizedSlackUserIds must be a JSON array; no Slack sender is admitted from it");
  }

  return [];
}

/**
 * Parse Telegram user IDs from environment variable or config array.
 * Returns empty array if neither is valid.
 */
function parseTelegramUserIds(
  envValue: string | undefined,
  configValue: unknown,
): string[] {
  if (envValue) {
    const ids = envValue
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^\d{5,15}$/.test(id));
    if (ids.length > 0) return ids;
  }

  if (Array.isArray(configValue)) {
    // Telegram reports user ids as JSON numbers, so a configured integer id counts the same as its string form.
    const ids = configValue
      .map((id) => (typeof id === "number" && Number.isSafeInteger(id) ? String(id) : id))
      .filter((id) => typeof id === "string" && /^\d{5,15}$/.test(id));
    if (ids.length > 0) return ids;
  } else if (configValue !== undefined) {
    reportSettingProblem("notifications.reply.authorizedTelegramUserIds must be a JSON array; no Telegram sender is admitted from it");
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
  } else if (configValue !== undefined) {
    reportSettingProblem("notifications.reply.authorizedDiscordUserIds must be a JSON array; no Discord sender is admitted from it");
  }

  return [];
}

/** The Telegram chat id from the environment: OMC_TELEGRAM_CHAT_ID, or one of its legacy names. */
function telegramChatIdFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_TELEGRAM_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_CHAT_ID || env.OMC_TELEGRAM_NOTIFIER_UID || undefined;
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
 * The reply-capable platforms (discord-bot, telegram, slack-bot) that are enabled. Empty when notifications are
 * disabled. Supports event-level platform config (not just top-level defaults).
 */
export function getReplyPlatforms(): ("discord-bot" | "telegram" | "slack-bot")[] {
  const notifConfig = getNotificationConfig();
  if (!notifConfig?.enabled) return [];
  const platforms: ("discord-bot" | "telegram" | "slack-bot")[] = [];
  if (getEnabledReplyPlatformConfig<DiscordBotNotificationConfig>(notifConfig, "discord-bot")) {
    platforms.push("discord-bot");
  }
  if (getEnabledReplyPlatformConfig<TelegramNotificationConfig>(notifConfig, "telegram")) {
    platforms.push("telegram");
  }
  if (getEnabledReplyPlatformConfig<SlackBotNotificationConfig>(notifConfig, "slack-bot")) {
    platforms.push("slack-bot");
  }
  return platforms;
}

/** Whether Feishu is an enabled reply platform. getReplyPlatforms does not list it. */
export function isFeishuReplyEnabled(): boolean {
  const notifConfig = getNotificationConfig();
  return !!notifConfig?.enabled && isPlatformActivated("feishu") && !!getEnabledReplyPlatformConfig<FeishuNotificationConfig>(notifConfig, "feishu");
}

/**
 * `notifications.followThrough` of .omc-config.json: the owner's platform id and the chats whose messages may be read.
 * Throws on a malformed source so a typo never widens what is read.
 */
export function getFollowThroughConfig(): FollowThroughPolicy {
  const raw = readRawConfig();
  const followThrough = (raw?.notifications as any)?.followThrough;
  const rawOwnerId = followThrough?.ownerId;
  // Telegram ids are numbers in JSON as often as strings; a whole number is the same id as its digits.
  const ownerId = typeof rawOwnerId === "number" && Number.isSafeInteger(rawOwnerId) ? String(rawOwnerId) : rawOwnerId;
  if (ownerId !== undefined && (typeof ownerId !== "string" || ownerId.trim() === "")) {
    throw new Error("notifications.followThrough.ownerId must be a non-empty platform id");
  }
  const sources: unknown = followThrough?.sources ?? [];
  if (!Array.isArray(sources)) throw new Error("notifications.followThrough.sources must be an array");
  return {
    ownerId: typeof ownerId === "string" ? ownerId.trim() : undefined,
    sources: sources.map((source) => parseChatRef(String(source))),
  };
}

/** A relay connector counts as a reply source when OMC_RELAY=1 and its URL is set. */
function relayInboundConfigured(notifConfig: NotificationConfig): boolean {
  return process.env.OMC_RELAY === "1" && !!notifConfig.adapters?.relay?.url;
}

/**
 * What the reply listener daemon runs, or null when there is nothing to run.
 *
 * With reply listening on, it is the full reply config with the platform tokens. With reply listening off and a relay
 * configured, it is the relay inbound alone (relayOnly): no platform tokens, no routes, no X, and no other platform polled.
 * An explicit OMC_REPLY_ENABLED=false turns the whole daemon off, relay included.
 */
export function getReplyListenerConfig(): (import("./types.js").ReplyConfig & ReturnType<typeof getReplyListenerPlatformConfig>) | null {
  const notifConfig = getNotificationConfig();
  const replyConfig = getReplyConfig();
  if (replyConfig) return { ...replyConfig, ...getReplyListenerPlatformConfig(notifConfig) };
  if (process.env.OMC_REPLY_ENABLED === "false") return null;
  if (!notifConfig?.enabled || !relayInboundConfigured(notifConfig)) return null;
  const replyRaw = (readRawConfig()?.notifications as any)?.reply;
  return { ...readReplySettings(replyRaw), enabled: false, routes: [], rooms: [], x: undefined, relayOnly: true };
}

/** The limits and the authorized senders from the environment and the file. */
function readReplySettings(replyRaw: any) {
  return {
    pollIntervalMs:
      parsePositiveInt(process.env.OMC_REPLY_POLL_INTERVAL_MS) ??
      parsePositiveInt(replyRaw?.pollIntervalMs) ??
      3000,
    maxMessageLength: replyRaw?.maxMessageLength ?? 500,
    rateLimitPerMinute:
      parsePositiveInt(process.env.OMC_REPLY_RATE_LIMIT) ??
      parsePositiveInt(replyRaw?.rateLimitPerMinute) ??
      10,
    includePrefix:
      process.env.OMC_REPLY_INCLUDE_PREFIX === "true"
        ? true
        : process.env.OMC_REPLY_INCLUDE_PREFIX === "false"
          ? false
          : replyRaw?.includePrefix !== false,
    authorizedDiscordUserIds: parseDiscordUserIds(
      process.env.OMC_REPLY_DISCORD_USER_IDS,
      replyRaw?.authorizedDiscordUserIds,
    ),
    authorizedTelegramUserIds: parseTelegramUserIds(
      process.env.OMC_REPLY_TELEGRAM_USER_IDS,
      replyRaw?.authorizedTelegramUserIds,
    ),
    authorizedSlackUserIds: parseSlackUserIds(
      process.env.OMC_REPLY_SLACK_USER_IDS,
      replyRaw?.authorizedSlackUserIds,
    ),
    mediaMaxMb: parsePositiveInt(replyRaw?.mediaMaxMb),
  };
}

/**
 * Whether reply listening is on: OMC_REPLY_ENABLED=false turns it off, =true turns it on, and an unset variable falls back to
 * `notifications.reply.enabled`. Reads only the given environment and the reply section.
 */
export function replyEnabledOf(env: NodeJS.ProcessEnv, replyRaw: { enabled?: unknown } | undefined): boolean {
  if (env.OMC_REPLY_ENABLED === "false") return false;
  return env.OMC_REPLY_ENABLED === "true" || replyRaw?.enabled === true;
}

/** replyEnabledOf with the reply section of the config file. Starts no process. */
export function replyEnabledFromConfig(env: NodeJS.ProcessEnv): boolean {
  return replyEnabledOf(env, (readRawConfig()?.notifications as any)?.reply);
}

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
export function getReplyConfig(): import("./types.js").ReplyConfig | null {
  // Check if any reply-capable platform (discord-bot, telegram, or slack-bot) is enabled.
  const notifConfig = getNotificationConfig();
  if (!notifConfig?.enabled) return null;

  const platforms = getReplyPlatforms();
  // Feishu also counts as reply-capable; getReplyPlatforms lists the three bot platforms only.
  // A chat adapter that takes input is a reply platform too: the daemon runs its inbound loop.
  const hasInboundAdapter = platformAdapters().some(
    (adapter) =>
      adapter.startInbound !== undefined &&
      isAdapterActivated(adapter.id) &&
      (adapter.id !== "relay" || relayInboundConfigured(notifConfig)),
  );
  const hasChatBot = platforms.length > 0 || isFeishuReplyEnabled();
  if (!hasChatBot && !hasInboundAdapter) {
    // The X adapter runs only next to a chat bot; say so when reply.x is switched on without one.
    if ((readRawConfig()?.notifications as any)?.reply?.x?.enabled === true) {
      console.warn(
        "[notifications] X reply adapter disabled: notifications.reply.x needs a chat bot (discord-bot, telegram, slack-bot or feishu) enabled",
      );
    }
    return null;
  }

  // Read reply-specific config
  const raw = readRawConfig();
  const replyRaw = (raw?.notifications as any)?.reply;

  if (!replyEnabledOf(process.env, replyRaw)) return null;

  const settings = readReplySettings(replyRaw);

  // SECURITY: If Discord bot is enabled but no authorized user IDs, log warning
  if (platforms.includes("discord-bot") && settings.authorizedDiscordUserIds.length === 0) {
    console.warn(
      "[notifications] Discord reply listening disabled: authorizedDiscordUserIds is empty. " +
      "Set OMC_REPLY_DISCORD_USER_IDS or add to .omc-config.json notifications.reply.authorizedDiscordUserIds"
    );
  }

  // A group chat takes replies only from listed senders, so an empty list there rejects every reply: say so at start.
  const telegramChatId = getEnabledReplyPlatformConfig<TelegramNotificationConfig>(notifConfig, "telegram")?.chatId;
  if (platforms.includes("telegram") && settings.authorizedTelegramUserIds.length === 0 && Number(telegramChatId) < 0) {
    console.warn(
      "[notifications] Telegram group replies are rejected: authorizedTelegramUserIds is empty. " +
      "Set OMC_REPLY_TELEGRAM_USER_IDS or add to .omc-config.json notifications.reply.authorizedTelegramUserIds"
    );
  }

  // Routes are read only with OMC_REPLY_ROUTES=1. A route or a room that fails validation turns the routes off and logs
  // why; the rest of the reply configuration still starts. Rooms are read only while OMC_ROOM_EVENTS=1; without the switch
  // every route keeps its own visible replies.
  let routes: ReturnType<typeof parseReplyRoutes> = [];
  let rooms: string[] = [];
  if (process.env.OMC_REPLY_ROUTES === "1") {
    try {
      const parsed = parseReplyRoutes(replyRaw?.routes);
      if (process.env.OMC_ROOM_EVENTS === "1") {
        const listened = getReplyListenerPlatformConfig(notifConfig);
        rooms = parseRooms(replyRaw?.rooms, parsed, {
          discordChannelId: listened.discordChannelId,
          slackChannelId: listened.slackChannelId,
        });
      }
      routes = markRoomRoutes(parsed, rooms);
    } catch (error) {
      console.warn(`[notifications] Chat routes disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The X adapter is read on its own: an invalid reply.x turns only X off and logs why, as invalid routes do.
  // It needs a chat bot (docs/REFERENCE.md): the ntfy adapter alone passes the gate above, so X is not read without one.
  let x: ReturnType<typeof parseXReplyConfig> = undefined;
  if (!hasChatBot) {
    if (replyRaw?.x?.enabled === true) {
      console.warn("[notifications] X reply adapter disabled: notifications.reply.x needs a chat bot (discord-bot, telegram, slack-bot or feishu) enabled");
    }
  } else {
    try {
      x = parseXReplyConfig(replyRaw?.x);
    } catch (error) {
      console.warn(`[notifications] X reply listening disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return {
    enabled: true,
    ...settings,
    routes,
    rooms,
    x,
  };
}

/** A chat sender allowed outside the pairing file. `variable` is set when the source is an environment variable. */
export interface ReplyAccessSource {
  platform: string;
  sender: string;
  /**
   * "environment", "reply config", "reply config x", "feishu config", "feishu config (profile <name>)", "feishu config (notifications.events)",
   * "route <platform> <chat>" (with a note when OMC_REPLY_ROUTES=1 is not set) or "private chat".
   */
  source: string;
  variable?: string;
}

/**
 * The chat senders allowed outside the pairing file: the reply user id lists, the Feishu open ids, the chat routes, the X
 * authors and the private Telegram chat. Reads the environment and the config file whether or not reply listening is on,
 * because a listed sender keeps access until it is removed. A part that does not parse is passed to onUnreadable and adds
 * nothing; the other parts are still listed. Mirrors what the listener reads: an environment list that holds a valid id
 * replaces the config list.
 */
export function replyAccessSources(
  onUnreadable: (problem: string) => void = (problem) => console.warn(`[notifications] ${problem}`),
): ReplyAccessSource[] {
  const env = process.env;
  const sources: ReplyAccessSource[] = [];
  const configFile = configFilePath();
  if (!notificationsFileIsJson()) {
    onUnreadable(`${configFile} does not parse; its reply senders are not listed`);
  } else if (existsSync(configFile)) {
    try {
      readFileSync(configFile, "utf-8");
    } catch (error) {
      onUnreadable(`${configFile} cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); its reply senders are not listed`);
    }
  }

  // An unparseable file reads as no config, so only the environment parts are listed, as the listener reads them.
  const raw = readRawConfig();
  const replyRaw = (raw?.notifications as any)?.reply;
  const feishuRaw = (raw?.notifications as any)?.feishu;

  const userLists: Array<{ platform: string; variable: string; fromEnv: string[]; fromConfig: string[] }> = [
    {
      platform: "telegram",
      variable: "OMC_REPLY_TELEGRAM_USER_IDS",
      fromEnv: parseTelegramUserIds(env.OMC_REPLY_TELEGRAM_USER_IDS, undefined),
      fromConfig: parseTelegramUserIds(undefined, replyRaw?.authorizedTelegramUserIds),
    },
    {
      platform: "discord-bot",
      variable: "OMC_REPLY_DISCORD_USER_IDS",
      fromEnv: parseDiscordUserIds(env.OMC_REPLY_DISCORD_USER_IDS, undefined),
      fromConfig: parseDiscordUserIds(undefined, replyRaw?.authorizedDiscordUserIds),
    },
    {
      platform: "slack-bot",
      variable: "OMC_REPLY_SLACK_USER_IDS",
      fromEnv: parseSlackUserIds(env.OMC_REPLY_SLACK_USER_IDS, undefined),
      fromConfig: parseSlackUserIds(undefined, replyRaw?.authorizedSlackUserIds),
    },
  ];
  for (const list of userLists) {
    if (list.fromEnv.length > 0) {
      for (const sender of list.fromEnv) sources.push({ platform: list.platform, sender, source: "environment", variable: list.variable });
    } else {
      for (const sender of list.fromConfig) sources.push({ platform: list.platform, sender, source: "reply config" });
    }
  }

  // Feishu: the environment list and the config list are both listed, so a sender in either is never reported as removed.
  // The listener admits Feishu ids only with OMC_FEISHU=1; each row that depends on it says so when the switch is off.
  const feishuNote = env.OMC_FEISHU === "1" ? "" : " (active only when the reply listener starts with OMC_FEISHU=1)";
  const profileName = env.OMC_NOTIFY_PROFILE;
  const profileFound = !!profileName && !!(raw?.notificationProfiles as Record<string, unknown> | undefined)?.[profileName];
  const feishuEnvIds = new Set(parseFeishuOpenIds(env.OMC_FEISHU_AUTHORIZED_OPEN_IDS));
  for (const sender of feishuEnvIds) {
    sources.push({ platform: "feishu", sender, source: "environment", variable: "OMC_FEISHU_AUTHORIZED_OPEN_IDS" });
  }
  // notifications.feishu is the block in use only when it is enabled and no notification profile is active.
  if (!profileFound && feishuRaw?.enabled === true) {
    for (const sender of new Set(feishuOpenIdsOf(feishuRaw.authorizedOpenIds))) {
      sources.push({ platform: "feishu", sender, source: `feishu config${feishuNote}` });
    }
  }

  // The Feishu block of the active config that the listener reads: the profile's block, or the first enabled event entry
  // when the top-level block is not enabled. A top-level block is already listed above, so it is listed here only for a
  // profile. Each place keeps its own rows, so an id that another place also holds is still shown.
  const config = getNotificationConfig(undefined, () => env, { quiet: true });
  const feishuPathSource = profileFound ? `feishu config (profile ${profileName})` : "feishu config (notifications.events)";
  if (config && (profileFound || !config.feishu?.enabled)) {
    const block = getEnabledReplyPlatformConfig<FeishuNotificationConfig>(config, "feishu");
    for (const sender of new Set(feishuOpenIdsOf(block?.authorizedOpenIds))) {
      sources.push({ platform: "feishu", sender, source: `${feishuPathSource}${feishuNote}` });
    }
  }

  // Routes are listed whether or not OMC_REPLY_ROUTES=1 is set here: the listener reads them only when it starts with it,
  // and the row says so.
  const routeNote = env.OMC_REPLY_ROUTES === "1" ? "" : " (active only when the reply listener starts with OMC_REPLY_ROUTES=1)";
  try {
    for (const route of parseReplyRoutes(replyRaw?.routes)) {
      // A chat adapter's senders pass its own gate (the environment list and the pairing file), never the route's allowFrom.
      if (platformAdapter(route.platform) !== undefined) continue;
      for (const sender of route.allowFrom) {
        sources.push({ platform: route.platform, sender, source: `route ${route.platform} ${route.chat}${routeNote}` });
      }
    }
  } catch (error) {
    onUnreadable(`notifications.reply.routes does not parse: ${error instanceof Error ? error.message : String(error)}`);
  }

  // X counts only when enabled; its allowFrom authors are read by the X adapter.
  if (replyRaw?.x?.enabled === true) {
    try {
      for (const sender of parseXReplyConfig(replyRaw.x)?.allowFrom ?? []) sources.push({ platform: "x", sender, source: "reply config x" });
    } catch (error) {
      onUnreadable(`notifications.reply.x does not parse: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // A positive Telegram chat id is a private chat: its sender needs no list. The chat id comes from the config, or from the
  // environment when the config has no Telegram block. The token is not needed for this, and the secrets helper is not run
  // here, so the chat stays listed when the token would come from the helper.
  const chatId = String(
    getReplyListenerPlatformConfig(config).telegramChatId ??
      (config?.telegram === undefined ? telegramChatIdFromEnv(env) : undefined) ??
      "",
  );
  if (/^[1-9]\d*$/.test(chatId)) {
    sources.push({ platform: "telegram", sender: chatId, source: "private chat" });
  }

  return sources;
}
