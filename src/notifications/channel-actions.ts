/**
 * Actions of the message_channel tool. A configured chat (Telegram, Discord bot, Slack bot, or a chat adapter)
 * takes send and react, addressed by `target`, which must be the chat the config names. A chat of a source takes a
 * reply, addressed by `chat_id`, only when the session emitted that chat id. Every call goes through an HttpClient,
 * so tests answer it at the HTTP level. Tokens come from the notification config, never from the model.
 */

import type { HttpClient, HttpRequest, HttpResponse } from './channel-transports.js';
import { slackEscape } from './channel-transports.js';
import { platformAdapter } from './platforms/registry.js';
import { redactTokens } from './redact.js';
import type { NotificationConfig, NotificationPayload } from './types.js';

export type ChannelActionName = 'send' | 'react' | 'upload-file' | 'send-rich';

export interface ChannelActionRequest {
  action: ChannelActionName;
  channel: string;
  /** A chat of a source, named by the chat id that the source emitted in this session. */
  chat_id?: string;
  /** A configured chat: the Telegram chat id, or the Discord or Slack channel id. */
  target?: string;
  message?: string;
  replyTo?: string;
  messageId?: string;
  emoji?: string;
  remove?: boolean;
  /** Project file to upload. */
  media?: string;
  filename?: string;
  title?: string;
}

export interface ChannelActionDeps {
  config: NotificationConfig | null;
  http: HttpClient;
}

/** Sources whose chats take replies. Their send paths are added with the sources. */
const SOURCE_CHANNELS: ReadonlySet<string> = new Set(['email', 'homeassistant', 'teams', 'lark']);

const emittedChats = new Set<string>();

/** Records a chat id that a source emitted in this session. A reply is allowed only to a recorded chat. */
export function rememberEmittedChat(source: string, chatId: string): void {
  emittedChats.add(JSON.stringify([source, chatId]));
}

/** Longest text per message. Discord's and Telegram's limits are the documented ones; Slack uses a conservative cut. */
const TEXT_LIMIT = { telegram: 4096, 'discord-bot': 2000, 'slack-bot': 4000 } as const;

const EXACTLY_ONE = 'give exactly one of chat_id (a chat of a source) and target (a configured chat)';

interface ConfiguredChat {
  token: string;
  /** The chat id the config names: Telegram chatId, or a Discord or Slack channelId. */
  chat: string;
}

/** Runs one action. Errors are thrown with a message that carries no token. */
export async function runChannelAction(request: ChannelActionRequest, deps: ChannelActionDeps): Promise<string> {
  if (request.chat_id !== undefined) {
    if (request.target !== undefined) throw new Error(EXACTLY_ONE);
    return replyToSourceChat(request);
  }

  // A chat adapter has one fixed destination, set in its own config, so it takes no target.
  const adapter = platformAdapter(request.channel);
  if (adapter) {
    if (request.action !== 'send') throw new Error(`chat adapter ${request.channel} supports only send`);
    const payload: NotificationPayload = {
      event: 'script-message',
      sessionId: 'message-channel',
      message: requireText(request.message, Number.POSITIVE_INFINITY),
      timestamp: new Date().toISOString(),
    };
    const result = await adapter.send(payload);
    if (!result.success) throw new Error(redactTokens(`${request.channel}: ${result.error ?? 'send failed'}`));
    return result.messageId ? `sent ${result.messageId}` : 'sent';
  }

  if (request.target === undefined) throw new Error(EXACTLY_ONE);
  const chat = configuredChat(deps.config, request.channel, request.target);
  switch (request.channel) {
    case 'telegram':
      return telegramAction(request, deps.http, chat);
    case 'discord-bot':
      return discordAction(request, deps.http, chat);
    case 'slack-bot':
      return slackAction(request, deps.http, chat);
    default:
      throw new Error(`unknown channel ${request.channel}`);
  }
}

function replyToSourceChat(request: ChannelActionRequest): never {
  const chatId = request.chat_id as string;
  if (!SOURCE_CHANNELS.has(request.channel)) {
    throw new Error(`channel ${request.channel} takes no chat_id: name a configured chat with target`);
  }
  if (!emittedChats.has(JSON.stringify([request.channel, chatId]))) {
    throw new Error(`chat_id ${chatId} was not emitted by channel ${request.channel} in this session`);
  }
  throw new Error(`channel ${request.channel} has no reply path in this build`);
}

/** The configured chat of a channel. The target must equal it, so a model cannot pick another chat. */
function configuredChat(config: NotificationConfig | null, channel: string, target: string): ConfiguredChat {
  let chat: ConfiguredChat | undefined;
  if (channel === 'telegram') {
    const block = config?.telegram;
    if (block?.enabled && block.botToken && block.chatId) chat = { token: block.botToken, chat: block.chatId };
  } else if (channel === 'discord-bot') {
    const block = config?.["discord-bot"];
    if (block?.enabled && block.botToken && block.channelId) chat = { token: block.botToken, chat: block.channelId };
  } else if (channel === 'slack-bot') {
    const block = config?.["slack-bot"];
    if (block?.enabled && block.botToken && block.channelId) chat = { token: block.botToken, chat: block.channelId };
  }
  if (!chat) throw new Error(`${channel} is not configured`);
  if (target !== chat.chat) throw new Error(`target ${target} does not match the configured ${channel} chat`);
  return chat;
}

function requireText(text: string | undefined, limit: number): string {
  if (text === undefined || text.length === 0) throw new Error('the action needs message text');
  if (text.length > limit) throw new Error(`message is longer than ${limit} characters`);
  return text;
}

function requireField(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) throw new Error(`the action needs ${name}`);
  return value;
}

function unsupported(request: ChannelActionRequest): never {
  throw new Error(`${request.action} is not available for ${request.channel}`);
}

async function telegramAction(request: ChannelActionRequest, http: HttpClient, chat: ConfiguredChat): Promise<string> {
  const call = async (method: string, payload: Record<string, unknown>): Promise<unknown> => {
    const response = await http({
      method: "POST",
      url: `https://api.telegram.org/bot${chat.token}/${method}`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return telegramReply(method, response);
  };

  switch (request.action) {
    case "send": {
      const text = requireText(request.message, TEXT_LIMIT.telegram);
      const result = (await call("sendMessage", {
        chat_id: chat.chat,
        text,
        ...(request.replyTo !== undefined ? { reply_to_message_id: Number(request.replyTo) } : {}),
      })) as { message_id: number };
      return `sent ${result.message_id}`;
    }
    case "react": {
      const messageId = Number(requireField(request.messageId, "messageId"));
      const emoji = requireField(request.emoji, "emoji");
      await call("setMessageReaction", {
        chat_id: chat.chat,
        message_id: messageId,
        reaction: request.remove ? [] : [{ type: "emoji", emoji }],
      });
      return request.remove ? "removed reaction" : "reacted";
    }
    default:
      return unsupported(request);
  }
}

/** The result of a Telegram Bot API call. A failure carries the API's description, never the token. */
function telegramReply(method: string, response: HttpResponse): unknown {
  let reply: { ok?: boolean; result?: unknown; description?: string };
  try {
    reply = JSON.parse(response.body) as typeof reply;
  } catch {
    throw new Error(`telegram ${method}: HTTP ${response.status}`);
  }
  if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
    throw new Error(redactTokens(`telegram ${method}: ${reply.description ?? `HTTP ${response.status}`}`));
  }
  return reply.result;
}

async function discordAction(request: ChannelActionRequest, http: HttpClient, chat: ConfiguredChat): Promise<string> {
  const base = `https://discord.com/api/v10/channels/${chat.chat}`;
  const call = async (method: HttpRequest["method"], url: string, payload?: Record<string, unknown>): Promise<HttpResponse> => {
    const response = await http({
      method,
      url,
      headers: { Authorization: `Bot ${chat.token}`, "Content-Type": "application/json" },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`discord ${method}: HTTP ${response.status}`);
    return response;
  };

  switch (request.action) {
    case "send": {
      const text = requireText(request.message, TEXT_LIMIT["discord-bot"]);
      const response = await call("POST", `${base}/messages`, {
        content: text,
        allowed_mentions: { parse: [] },
        ...(request.replyTo !== undefined ? { message_reference: { message_id: request.replyTo } } : {}),
      });
      return `sent ${(JSON.parse(response.body) as { id: string }).id}`;
    }
    case "react": {
      const messageId = requireField(request.messageId, "messageId");
      const emoji = requireField(request.emoji, "emoji");
      const method = request.remove ? "DELETE" : "PUT";
      await call(method, `${base}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`);
      return request.remove ? "removed reaction" : "reacted";
    }
    default:
      return unsupported(request);
  }
}

async function slackAction(request: ChannelActionRequest, http: HttpClient, chat: ConfiguredChat): Promise<string> {
  const call = async (method: string, payload: Record<string, unknown>): Promise<{ ts?: string }> => {
    const response = await http({
      method: "POST",
      url: `https://slack.com/api/${method}`,
      headers: { Authorization: `Bearer ${chat.token}`, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });
    let reply: { ok?: boolean; error?: string; ts?: string };
    try {
      reply = JSON.parse(response.body) as typeof reply;
    } catch {
      throw new Error(`slack ${method}: HTTP ${response.status}`);
    }
    if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
      throw new Error(redactTokens(`slack ${method}: ${reply.error ?? `HTTP ${response.status}`}`));
    }
    return reply;
  };

  switch (request.action) {
    case "send": {
      const text = slackEscape(requireText(request.message, TEXT_LIMIT["slack-bot"]));
      const reply = await call("chat.postMessage", {
        channel: chat.chat,
        text,
        ...(request.replyTo !== undefined ? { thread_ts: request.replyTo } : {}),
      });
      return `sent ${reply.ts}`;
    }
    case "react": {
      const timestamp = requireField(request.messageId, "messageId");
      const name = requireField(request.emoji, "emoji").replace(/:/g, "");
      await call(request.remove ? "reactions.remove" : "reactions.add", { channel: chat.chat, timestamp, name });
      return request.remove ? "removed reaction" : "reacted";
    }
    default:
      return unsupported(request);
  }
}
