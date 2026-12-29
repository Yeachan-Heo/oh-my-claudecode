/**
 * Actions of the message_channel tool. A configured chat (Telegram, Discord bot, Slack bot, or a chat adapter)
 * takes send, react and upload-file, addressed by `target`, which must be the chat the config names. A chat of a
 * source takes a reply, addressed by `chat_id`, only when the session emitted that chat id. A chat adapter takes send
 * only, when its OMC_<ID>=1 switch is set; the handoff gate does not apply to a send the model makes. Every call goes
 * through an HttpClient, so tests answer it at the HTTP level. Tokens come from the notification config, never from the
 * model.
 */

import { randomBytes } from 'crypto';
import { readFileSync, statSync } from 'fs';
import { basename, isAbsolute, join } from 'path';
import { verifyPath } from '../../scripts/provider/lib/advisor-input.cjs';
import { haConnection, haRest } from '../integrations/homeassistant.js';
import { sendTeamsMessage } from '../integrations/msgraph/teams.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { resolveToolFile } from '../tools/tool-output.js';
import { isOffRecordEgress } from '../../scripts/lib/off-record-gate.mjs';
import type { HttpClient, HttpResponse } from './channel-transports.js';
import { slackEscape } from './channel-transports.js';
import { sendTelegramDocument } from './dispatcher.js';
import { isAdapterActivated, platformAdapter } from './platforms/registry.js';
import { redactReplyTokens, redactTokens } from './redact.js';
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
const SOURCE_CHANNELS: ReadonlySet<string> = new Set(['email', 'teams', 'lark']);

const emittedChats = new Set<string>();

/** Sends `text` to a chat that the source emitted in this session. Returns a short result for the model. */
export type SourceReply = (chatId: string, text: string) => Promise<string>;

const sourceReplies = new Map<string, SourceReply>();

/** Registers the reply path of a source. A source without one refuses every reply. */
export function registerSourceReply(source: string, reply: SourceReply): void {
  if (sourceReplies.has(source)) throw new Error(`reply path already registered: ${source}`);
  sourceReplies.set(source, reply);
}

/** Records a chat id that a source emitted in this session. A reply is allowed only to a recorded chat. */
export function rememberEmittedChat(source: string, chatId: string): void {
  emittedChats.add(JSON.stringify([source, chatId]));
}

/** Longest text per message. Discord's and Telegram's limits are the documented ones; Slack uses a conservative cut. */
const TEXT_LIMIT = { telegram: 4096, 'discord-bot': 2000, 'slack-bot': 4000 } as const;

/** Largest file uploaded to Discord or Slack, which read it into memory. Telegram's own limit applies to Telegram. */
const UPLOAD_LIMIT_BYTES = 25 * 1024 * 1024;

const EXACTLY_ONE = 'give exactly one of chat_id (a chat of a source) and target (a configured chat)';

interface ConfiguredChat {
  token: string;
  /** The chat id the config names: Telegram chatId, or a Discord or Slack channelId. */
  chat: string;
}

/** Runs one action. Errors are thrown with a message that carries no token. */
export async function runChannelAction(input: ChannelActionRequest, deps: ChannelActionDeps): Promise<string> {
  // Every action sends to a chat (a reaction and a file upload included), so the off-record switch refuses all of them.
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    throw new Error('This session is off-record: nothing is sent to a chat.');
  }
  // Text the model writes is masked as reply text is in notifications, before it leaves the process.
  const request: ChannelActionRequest = {
    ...input,
    ...(input.message !== undefined ? { message: redactReplyTokens(input.message) } : {}),
    ...(input.title !== undefined ? { title: redactReplyTokens(input.title) } : {}),
  };
  if (request.channel === 'homeassistant') {
    if (request.chat_id !== undefined || request.target !== undefined) throw new Error('homeassistant takes no chat_id or target');
    return homeassistantNotify(request, deps.http);
  }
  if (request.chat_id !== undefined) {
    if (request.target !== undefined) throw new Error(EXACTLY_ONE);
    return replyToSourceChat(request);
  }

  // Teams has one fixed destination, set in the environment (OMC_TEAMS_*), so it takes no target.
  if (request.channel === 'teams') {
    if (request.action !== 'send') throw new Error('teams supports only send');
    return sendTeamsMessage(requireText(request.message, Number.POSITIVE_INFINITY), { http: deps.http });
  }

  // A chat adapter has one fixed destination, set in its own config, so it takes no target.
  const adapter = platformAdapter(request.channel);
  if (adapter) {
    if (request.action !== 'send') throw new Error(`chat adapter ${request.channel} supports only send`);
    if (!isAdapterActivated(request.channel)) throw new Error(`${request.channel} is not enabled`);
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
  if (request.action === 'send-rich' && request.channel !== 'telegram') throw new Error('send-rich is Telegram only');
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

/** Home Assistant has no chat: a reply is a persistent notification titled OMC. */
/** The Home Assistant channel is on with the tool group switch, or with the source named in the channel source list. */
export function homeassistantSwitchOn(env: NodeJS.ProcessEnv): boolean {
  const named = (value: string | undefined): string[] => (value ?? '').split(',').map((entry) => entry.trim());
  return (
    env.OMC_HOMEASSISTANT === '1' || named(env.OMC_ENABLE_TOOLS).includes('homeassistant') || named(env.OMC_CHANNEL_SOURCES).includes('homeassistant')
  );
}

async function homeassistantNotify(request: ChannelActionRequest, http: HttpClient): Promise<string> {
  if (request.action !== 'send') throw new Error('homeassistant supports only send');
  if (!homeassistantSwitchOn(process.env)) {
    throw new Error('homeassistant is off: set OMC_HOMEASSISTANT=1, or name homeassistant in OMC_ENABLE_TOOLS or OMC_CHANNEL_SOURCES');
  }
  const conn = haConnection(process.env);
  if (!conn) throw new Error('homeassistant is not configured: set HASS_TOKEN and HASS_URL');
  const message = requireText(request.message, Number.POSITIVE_INFINITY);
  await haRest(http, conn, 'POST', '/api/services/persistent_notification/create', { title: 'OMC', message });
  return 'sent';
}

async function replyToSourceChat(request: ChannelActionRequest): Promise<string> {
  const chatId = request.chat_id as string;
  if (!SOURCE_CHANNELS.has(request.channel)) {
    throw new Error(`channel ${request.channel} takes no chat_id: name a configured chat with target`);
  }
  if (!emittedChats.has(JSON.stringify([request.channel, chatId]))) {
    throw new Error(`chat_id ${chatId} was not emitted by channel ${request.channel} in this session`);
  }
  const reply = sourceReplies.get(request.channel);
  if (!reply) throw new Error(`channel ${request.channel} has no reply path in this build`);
  if (request.action !== 'send') throw new Error(`channel ${request.channel} takes only send for a source chat`);
  return reply(chatId, requireText(request.message, Number.POSITIVE_INFINITY));
}

/** The configured chat of a channel. The target must equal it, so a model cannot pick another chat. */
function configuredChat(config: NotificationConfig | null, channel: string, target: string): ConfiguredChat {
  let chat: ConfiguredChat | undefined;
  if (channel === 'telegram') {
    const block = config?.telegram;
    if (block?.enabled && block.botToken && block.chatId) chat = { token: block.botToken, chat: block.chatId };
  } else if (channel === 'discord-bot') {
    const block = config?.['discord-bot'];
    if (block?.enabled && block.botToken && block.channelId) chat = { token: block.botToken, chat: block.channelId };
  } else if (channel === 'slack-bot') {
    const block = config?.['slack-bot'];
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

/**
 * A project file for an upload. It must lie inside the project, must not be a key or secret file, and must be a
 * regular file; with `limitBytes` it must not be larger. A refusal names the reason and reads nothing.
 */
export function projectFile(media: string | undefined, limitBytes?: number): { filePath: string; name: string; size: number } {
  if (media === undefined || media === '') throw new Error('upload-file needs media: a project file path');
  try {
    const root = validateWorkingDirectory();
    const requested = isAbsolute(media) ? media : join(root, media);
    const filePath = resolveToolFile(requested, { insideProject: true });
    const verdict = verifyPath(filePath, root);
    if ('refusal' in verdict) throw new Error(verdict.refusal);
    const stats = statSync(filePath);
    if (!stats.isFile()) throw new Error('Not a regular file');
    if (limitBytes !== undefined && stats.size > limitBytes) {
      throw new Error(`File is larger than ${limitBytes / (1024 * 1024)} MiB`);
    }
    return { filePath, name: basename(filePath), size: stats.size };
  } catch (error) {
    throw new Error(`File refused: ${(error as Error).message}`);
  }
}

async function telegramAction(request: ChannelActionRequest, http: HttpClient, chat: ConfiguredChat): Promise<string> {
  const call = async (method: string, payload: Record<string, unknown>): Promise<unknown> => {
    const response = await http({
      method: 'POST',
      url: `https://api.telegram.org/bot${chat.token}/${method}`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return telegramReply(method, response);
  };

  switch (request.action) {
    case 'send': {
      const text = requireText(request.message, TEXT_LIMIT.telegram);
      const result = (await call('sendMessage', {
        chat_id: chat.chat,
        text,
        ...(request.replyTo !== undefined ? { reply_to_message_id: Number(request.replyTo) } : {}),
      })) as { message_id: number };
      return `sent ${result.message_id}`;
    }
    case 'react': {
      const messageId = Number(requireField(request.messageId, 'messageId'));
      const emoji = requireField(request.emoji, 'emoji');
      await call('setMessageReaction', {
        chat_id: chat.chat,
        message_id: messageId,
        reaction: request.remove ? [] : [{ type: 'emoji', emoji }],
      });
      return request.remove ? 'removed reaction' : 'reacted';
    }
    case 'upload-file': {
      // sendTelegramDocument checks the Bot API limit and the token format, and redacts the token from its errors.
      const file = projectFile(request.media);
      const name = redactReplyTokens(request.filename ?? file.name);
      const result = await sendTelegramDocument(
        { enabled: true, botToken: chat.token, chatId: chat.chat },
        { filePath: file.filePath, fileName: name, caption: request.message, replyTo: request.replyTo },
      );
      if (!result.success) throw new Error(`telegram upload failed: ${result.error ?? 'unknown error'}`);
      return `uploaded ${name}`;
    }
    case 'send-rich': {
      // sendRichMessage takes the markdown as is: no parse_mode and no conversion here.
      await call('sendRichMessage', { chat_id: chat.chat, rich_message: { markdown: requireText(request.message, Number.POSITIVE_INFINITY) } });
      return 'sent rich';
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
  const call = async (method: 'POST' | 'PUT' | 'DELETE', url: string, payload?: Record<string, unknown>): Promise<HttpResponse> => {
    const response = await http({
      method,
      url,
      headers: { Authorization: `Bot ${chat.token}`, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`discord ${method}: HTTP ${response.status}`);
    return response;
  };

  switch (request.action) {
    case 'send': {
      const text = requireText(request.message, TEXT_LIMIT['discord-bot']);
      const response = await call('POST', `${base}/messages`, {
        content: text,
        allowed_mentions: { parse: [] },
        ...(request.replyTo !== undefined ? { message_reference: { message_id: request.replyTo } } : {}),
      });
      return `sent ${(JSON.parse(response.body) as { id: string }).id}`;
    }
    case 'react': {
      const messageId = requireField(request.messageId, 'messageId');
      if (!/^\d+$/.test(messageId)) throw new Error('messageId must be a Discord message id: digits only');
      const emoji = requireField(request.emoji, 'emoji');
      await call(request.remove ? 'DELETE' : 'PUT', `${base}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`);
      return request.remove ? 'removed reaction' : 'reacted';
    }
    case 'upload-file': {
      const file = projectFile(request.media, UPLOAD_LIMIT_BYTES);
      const bytes = readFileSync(file.filePath);
      const name = (redactReplyTokens(request.filename ?? file.name)).replace(/["\r\n]/g, '_');
      const boundary = `omc${randomBytes(16).toString('hex')}`;
      const payload = JSON.stringify({
        content: request.message ?? '',
        allowed_mentions: { parse: [] },
        attachments: [{ id: 0, filename: name }],
        ...(request.replyTo !== undefined ? { message_reference: { message_id: request.replyTo } } : {}),
      });
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n` +
            `${payload}\r\n--${boundary}\r\n` +
            `Content-Disposition: form-data; name="files[0]"; filename="${name}"\r\n` +
            'Content-Type: application/octet-stream\r\n\r\n',
          'utf8',
        ),
        bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
      ]);
      const response = await http({
        method: 'POST',
        url: `${base}/messages`,
        headers: { Authorization: `Bot ${chat.token}`, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
        bytes: body,
      });
      if (response.status < 200 || response.status >= 300) throw new Error(`discord upload: HTTP ${response.status}`);
      return `uploaded ${name}`;
    }
    default:
      return unsupported(request);
  }
}

/** A Slack Web API call. Form calls send form fields; the others send JSON. A failure carries the API's error. */
async function slackApi(
  http: HttpClient,
  token: string,
  method: string,
  payload: Record<string, unknown>,
  form = false,
): Promise<{ ts?: string; upload_url?: string; file_id?: string }> {
  const body = form
    ? new URLSearchParams(Object.entries(payload).map(([key, value]): [string, string] => [key, String(value)])).toString()
    : JSON.stringify(payload);
  const response = await http({
    method: 'POST',
    url: `https://slack.com/api/${method}`,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8',
    },
    body,
  });
  let reply: { ok?: boolean; error?: string; ts?: string; upload_url?: string; file_id?: string };
  try {
    reply = JSON.parse(response.body) as typeof reply;
  } catch {
    throw new Error(`slack ${method}: HTTP ${response.status}`);
  }
  if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
    throw new Error(redactTokens(`slack ${method}: ${reply.error ?? `HTTP ${response.status}`}`));
  }
  return reply;
}

async function slackAction(request: ChannelActionRequest, http: HttpClient, chat: ConfiguredChat): Promise<string> {
  switch (request.action) {
    case 'send': {
      const text = slackEscape(requireText(request.message, TEXT_LIMIT['slack-bot']));
      const reply = await slackApi(http, chat.token, 'chat.postMessage', {
        channel: chat.chat,
        text,
        ...(request.replyTo !== undefined ? { thread_ts: request.replyTo } : {}),
      });
      return `sent ${reply.ts}`;
    }
    case 'react': {
      const timestamp = requireField(request.messageId, 'messageId');
      const name = requireField(request.emoji, 'emoji').replace(/:/g, '');
      await slackApi(http, chat.token, request.remove ? 'reactions.remove' : 'reactions.add', {
        channel: chat.chat,
        timestamp,
        name,
      });
      return request.remove ? 'removed reaction' : 'reacted';
    }
    case 'upload-file': {
      // Three steps: a transfer URL for the file, the bytes to that URL, then the share into the channel.
      const file = projectFile(request.media, UPLOAD_LIMIT_BYTES);
      const bytes = readFileSync(file.filePath);
      const name = redactReplyTokens(request.filename ?? file.name);
      const ticket = await slackApi(http, chat.token, 'files.getUploadURLExternal', { filename: name, length: bytes.length }, true);
      if (!ticket.upload_url || !ticket.file_id) throw new Error('slack files.getUploadURLExternal: no upload URL');
      const sent = await http({
        method: 'POST',
        url: ticket.upload_url,
        headers: { 'Content-Type': 'application/octet-stream' },
        bytes,
      });
      if (sent.status < 200 || sent.status >= 300) throw new Error(`slack upload: HTTP ${sent.status}`);
      await slackApi(http, chat.token, 'files.completeUploadExternal', {
        files: [{ id: ticket.file_id, title: request.title ?? name }],
        channel_id: chat.chat,
        ...(request.message ? { initial_comment: slackEscape(requireText(request.message, TEXT_LIMIT['slack-bot'])) } : {}),
        ...(request.replyTo !== undefined ? { thread_ts: request.replyTo } : {}),
      });
      return `uploaded ${name}`;
    }
    default:
      return unsupported(request);
  }
}
