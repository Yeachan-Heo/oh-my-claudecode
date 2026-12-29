/**
 * Confirmation sent to the chat a commitment came from when the owner accepts it. The sends go through the
 * notification dispatcher with the configured bot tokens.
 */

import { getNotificationConfig, getReplyListenerPlatformConfig } from "../../notifications/config.js";
import { sendDiscordBot, sendFeishu, sendSlackBot, sendTelegram } from "../../notifications/dispatcher.js";
import type { NotificationPayload } from "../../notifications/types.js";
import type { Commitment } from "./store.js";

/** `<channel>:<chat>` of the message a commitment came from, e.g. `tg:1`. */
export function sourceChatRef(entry: Commitment): string {
  return `${entry.sourceRef.channel}:${entry.sourceRef.chat}`;
}

export function acknowledgementText(entry: Commitment): string {
  const due = entry.due === null ? "" : ` (due ${entry.due})`;
  return `Recorded ${entry.id}: ${entry.text}${due}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Sends one text to a `<channel>:<chat>` reference. Returns false when the platform has no bot token or refuses
 * the message. Telegram text is sent as HTML with its markup characters escaped.
 */
export async function sendToChatRef(chatRef: string, text: string): Promise<boolean> {
  const separator = chatRef.indexOf(":");
  const channel = chatRef.slice(0, separator);
  const chat = chatRef.slice(separator + 1);
  const platform = getReplyListenerPlatformConfig(getNotificationConfig());
  // The senders read only the message text; the event and session fields are required by the type only.
  const payload: NotificationPayload = {
    event: "session-end",
    sessionId: "",
    message: text,
    timestamp: new Date().toISOString(),
  };

  switch (channel) {
    case "tg": {
      if (!platform.telegramBotToken) return false;
      const result = await sendTelegram(
        {
          enabled: true,
          botToken: platform.telegramBotToken,
          chatId: chat,
          parseMode: "HTML",
        },
        { ...payload, message: escapeHtml(text) },
      );
      return result.success;
    }
    case "dc": {
      if (!platform.discordBotToken) return false;
      const result = await sendDiscordBot(
        { enabled: true, botToken: platform.discordBotToken, channelId: chat },
        payload,
      );
      return result.success;
    }
    case "sl": {
      if (!platform.slackBotToken) return false;
      const result = await sendSlackBot({ enabled: true, botToken: platform.slackBotToken, channelId: chat }, payload);
      return result.success;
    }
    case "lk": {
      const result = await sendFeishu(
        {
          enabled: true,
          appId: platform.feishuAppId,
          appSecret: platform.feishuAppSecret,
          chatId: chat,
          domain: platform.feishuDomain,
        },
        payload,
      );
      return result.success;
    }
    default:
      return false;
  }
}
