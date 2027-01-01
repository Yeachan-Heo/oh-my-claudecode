/**
 * The chat target and the configuration that sends to it, shared by the chat queue
 * (chat-outbox.ts). A target names where a message goes without naming a secret: the bot
 * id and chat id for Telegram, the channel id for the Discord and Slack bots, and the first
 * 16 hex characters of the sha256 of the webhook URL for the Discord and Slack webhooks.
 */
import { createHash } from "node:crypto";
import { getDefaultNotificationConfig, getNotificationConfig, notificationProfileNames } from "./config.js";
import {
  defaultChannelHttp,
  discordDestination,
  slackDestination,
  telegramDestination,
  type ChannelDestination,
} from "./channel-transports.js";
import { getEffectivePlatformConfig } from "./dispatcher.js";
import { secretsEnvironment } from "./secrets-helper.js";
import type { ChatPlatform } from "./chat-outbox.js";
import type {
  DiscordBotNotificationConfig,
  DiscordNotificationConfig,
  NotificationConfig,
  NotificationEvent,
  SlackBotNotificationConfig,
  SlackNotificationConfig,
  TelegramNotificationConfig,
} from "./types.js";

export type ChatPlatformConfig =
  | TelegramNotificationConfig
  | DiscordNotificationConfig
  | DiscordBotNotificationConfig
  | SlackNotificationConfig
  | SlackBotNotificationConfig;

const WEBHOOK_TARGET_LENGTH = 16;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A Telegram chat id as text. The config may hold it as a number, as Telegram's own ids are. */
function chatIdText(value: unknown): string | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) ? String(value) : undefined;
  return nonEmpty(value);
}

function webhookTarget(url: unknown): string | undefined {
  const text = nonEmpty(url);
  if (text === undefined) return undefined;
  return createHash("sha256").update(text).digest("hex").slice(0, WEBHOOK_TARGET_LENGTH);
}

/**
 * The destination that reads and writes the messages of one chat, or undefined when the config lacks the token or the chat.
 * Only Telegram, Discord bot and Slack bot have one: the webhooks cannot edit or reply.
 */
export function replyDestination(platform: ChatPlatform, config: ChatPlatformConfig): ChannelDestination | undefined {
  if (platform === "telegram") {
    const telegram = config as TelegramNotificationConfig;
    const chatId = chatIdText(telegram.chatId);
    return telegram.botToken && chatId !== undefined
      ? telegramDestination({ botToken: telegram.botToken, chatId }, defaultChannelHttp)
      : undefined;
  }
  if (platform === "discord-bot") {
    const discord = config as DiscordBotNotificationConfig;
    return discord.botToken && discord.channelId
      ? discordDestination({ botToken: discord.botToken, channelId: discord.channelId }, defaultChannelHttp)
      : undefined;
  }
  if (platform === "slack-bot") {
    const slack = config as SlackBotNotificationConfig;
    return slack.botToken && slack.channelId
      ? slackDestination({ botToken: slack.botToken, channelId: slack.channelId }, defaultChannelHttp)
      : undefined;
  }
  return undefined;
}

/** The target of a configured chat, or undefined when the config lacks what the target needs. */
export function chatTarget(platform: ChatPlatform, config: ChatPlatformConfig): string | undefined {
  switch (platform) {
    case "telegram": {
      const { botToken, chatId } = config as TelegramNotificationConfig;
      const colon = typeof botToken === "string" ? botToken.indexOf(":") : -1;
      const chat = chatIdText(chatId);
      if (colon <= 0 || chat === undefined) return undefined;
      return `${botToken.slice(0, colon)}:${chat}`;
    }
    case "discord-bot":
      return nonEmpty((config as DiscordBotNotificationConfig).channelId);
    case "slack-bot":
      return nonEmpty((config as SlackBotNotificationConfig).channelId);
    case "discord":
      return webhookTarget((config as DiscordNotificationConfig).webhookUrl);
    case "slack":
      return webhookTarget((config as SlackNotificationConfig).webhookUrl);
  }
}

/**
 * The notification configurations a chat send can read: the default one and each named
 * profile, with secrets from the environment and the secrets helper. A config that is off
 * is left out.
 */
function enabledConfigs(): NotificationConfig[] {
  const configs: NotificationConfig[] = [];
  // The default section is read directly: getNotificationConfig(undefined) would return the OMC_NOTIFY_PROFILE profile.
  const defaults = getDefaultNotificationConfig(secretsEnvironment);
  if (defaults?.enabled === true) configs.push(defaults);
  for (const name of notificationProfileNames()) {
    const config = getNotificationConfig(name, secretsEnvironment, { quiet: true });
    if (config?.enabled === true) configs.push(config);
  }
  return configs;
}

/**
 * The configuration that sends to a chat target for an event, or undefined when no enabled block
 * of any configuration has that target. The queue does not check the OMC_TELEGRAM-style switches:
 * the session that queued the message already passed them.
 *
 * Blocks are tried in this order, across all configurations, and the first match wins:
 * 1. the block of this event (channel-block has none);
 * 2. the platform's default block;
 * 3. the block of another event.
 */
export function chatConfigFor(
  platform: ChatPlatform,
  target: string,
  event: NotificationEvent | "channel-block",
): ChatPlatformConfig | undefined {
  const ownEvent = event === "channel-block" ? undefined : event;
  const configs = enabledConfigs();
  const matching = (block: ChatPlatformConfig | undefined): ChatPlatformConfig | undefined =>
    block?.enabled === true && chatTarget(platform, block) === target ? block : undefined;

  if (ownEvent !== undefined) {
    for (const config of configs) {
      if (config.events?.[ownEvent]?.[platform] === undefined) continue;
      const found = matching(getEffectivePlatformConfig<ChatPlatformConfig>(platform, config, ownEvent));
      if (found) return found;
    }
  }
  for (const config of configs) {
    const found = matching(config[platform]);
    if (found) return found;
  }
  for (const config of configs) {
    for (const other of Object.keys(config.events ?? {}) as NotificationEvent[]) {
      if (other === ownEvent || config.events?.[other]?.[platform] === undefined) continue;
      const found = matching(getEffectivePlatformConfig<ChatPlatformConfig>(platform, config, other));
      if (found) return found;
    }
  }
  return undefined;
}
