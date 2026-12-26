/**
 * Chat calls for the channel stream: what a progress draft and a text
 * block need in one chat. Each destination wraps one configured chat. The HTTP
 * call is a parameter, so tests answer it with a fake at the HTTP level; the
 * default sends Telegram over https with the dispatcher's options (IPv4, proxy)
 * and the other platforms with fetch.
 */
import { request as httpsRequest } from 'https';
import { telegramApiRequestOptions } from './dispatcher.js';
import { redactTokens } from './redact.js';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Raw bytes of a file upload. Sent in place of body. */
  bytes?: Uint8Array;
}

export interface HttpResponse {
  status: number;
  body: string;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

export type ChannelPlatform = 'telegram' | 'discord-bot' | 'slack-bot';

/** One chat that a stream writes to. Message ids are the platform's ids, as strings. */
export interface ChannelDestination {
  platform: ChannelPlatform;
  /** Longest message the platform takes, in characters; a text block is cut to it. */
  textLimit: number;
  /** `silent` asks for no notification on the chat's side; only Telegram takes the flag. */
  sendText(text: string, silent: boolean): Promise<string>;
  editText(messageId: string, text: string): Promise<void>;
  deleteText(messageId: string): Promise<void>;
  /** Typing indicator; absent where the platform has none. */
  typing?(): Promise<void>;
}

/** A chat API call that did not succeed. The message holds the platform's description, never a token. */
export class ChannelApiError extends Error {}

const CALL_TIMEOUT_MS = 10_000;

const TELEGRAM_TEXT_LIMIT = 4096;
const DISCORD_TEXT_LIMIT = 2000;
/** Slack's limit is not checked against its documentation here; 4000 is a conservative cut. */
const SLACK_TEXT_LIMIT = 4000;

/** Telegram over https with the dispatcher's options; everything else over fetch. */
export const defaultChannelHttp: HttpClient = (request) =>
  new URL(request.url).hostname === 'api.telegram.org' ? telegramCall(request) : fetchCall(request);

function telegramCall(request: HttpRequest): Promise<HttpResponse> {
  if (request.method !== 'POST') return Promise.reject(new ChannelApiError('telegram calls are POST'));
  const url = new URL(request.url);
  const body = request.body ?? '';
  return new Promise((resolve, reject) => {
    const req = httpsRequest(telegramApiRequestOptions(`${url.pathname}${url.search}`, Buffer.byteLength(body)), (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }));
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    req.end(body);
  });
}

async function fetchCall(request: HttpRequest): Promise<HttpResponse> {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.bytes ?? request.body,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  return { status: response.status, body: await response.text() };
}

interface TelegramReply {
  ok?: boolean;
  result?: unknown;
  description?: string;
}

/** Chat text, masked as conversation text: a token the assistant quoted never reaches the chat. */
function maskChatText(text: string): string {
  return redactTokens(text, { keyShapes: true, tokenShapedAuthorization: true });
}

/** Slack text with the characters its mrkdwn parser reads as markup or as a mention escaped. */
export function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A Telegram destination for one chat. Drafts are sent silently and the chat is not pinged for each edit; text blocks ping. */
export function telegramDestination(config: { botToken: string; chatId: string }, http: HttpClient): ChannelDestination {
  const call = async (method: string, payload: Record<string, unknown>): Promise<unknown> => {
    const response = await http({
      method: 'POST',
      url: `https://api.telegram.org/bot${config.botToken}/${method}`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    let reply: TelegramReply;
    try {
      reply = JSON.parse(response.body) as TelegramReply;
    } catch {
      throw new ChannelApiError(`telegram ${method}: HTTP ${response.status}`);
    }
    if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
      throw new ChannelApiError(`telegram ${method}: ${reply.description ?? `HTTP ${response.status}`}`);
    }
    return reply.result;
  };

  return {
    platform: 'telegram',
    textLimit: TELEGRAM_TEXT_LIMIT,
    async sendText(text, silent) {
      const result = (await call('sendMessage', { chat_id: config.chatId, text: maskChatText(text), disable_notification: silent })) as { message_id: number };
      return String(result.message_id);
    },
    async editText(messageId, text) {
      try {
        await call('editMessageText', { chat_id: config.chatId, message_id: Number(messageId), text: maskChatText(text) });
      } catch (error) {
        // An edit with the same text is not a failure: the draft already shows it.
        if (!(error instanceof ChannelApiError) || !error.message.includes('message is not modified')) throw error;
      }
    },
    async deleteText(messageId) {
      await call('deleteMessage', { chat_id: config.chatId, message_id: Number(messageId) });
    },
    async typing() {
      await call('sendChatAction', { chat_id: config.chatId, action: 'typing' });
    },
  };
}

/** A Discord destination for one channel. Mentions in the text never ping. */
export function discordDestination(config: { botToken: string; channelId: string }, http: HttpClient): ChannelDestination {
  const base = `https://discord.com/api/v10/channels/${config.channelId}`;
  const send = async (method: HttpRequest['method'], url: string, payload?: Record<string, unknown>): Promise<HttpResponse> => {
    const response = await http({
      method,
      url,
      headers: { Authorization: `Bot ${config.botToken}`, 'Content-Type': 'application/json' },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    if (response.status < 200 || response.status >= 300) throw new ChannelApiError(`discord ${method}: HTTP ${response.status}`);
    return response;
  };

  return {
    platform: 'discord-bot',
    textLimit: DISCORD_TEXT_LIMIT,
    async sendText(text) {
      const response = await send('POST', `${base}/messages`, { content: maskChatText(text), allowed_mentions: { parse: [] } });
      return String((JSON.parse(response.body) as { id: string }).id);
    },
    async editText(messageId, text) {
      await send('PATCH', `${base}/messages/${messageId}`, { content: maskChatText(text), allowed_mentions: { parse: [] } });
    },
    async deleteText(messageId) {
      await send('DELETE', `${base}/messages/${messageId}`);
    },
    async typing() {
      await send('POST', `${base}/typing`);
    },
  };
}

interface SlackReply {
  ok?: boolean;
  error?: string;
  ts?: string;
}

/** A Slack destination for one channel. Slack has no typing action here, so none is sent. */
export function slackDestination(config: { botToken: string; channelId: string }, http: HttpClient): ChannelDestination {
  const call = async (method: string, payload: Record<string, unknown>): Promise<SlackReply> => {
    const response = await http({
      method: 'POST',
      url: `https://slack.com/api/${method}`,
      headers: { Authorization: `Bearer ${config.botToken}`, 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    });
    let reply: SlackReply;
    try {
      reply = JSON.parse(response.body) as SlackReply;
    } catch {
      throw new ChannelApiError(`slack ${method}: HTTP ${response.status}`);
    }
    if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
      throw new ChannelApiError(`slack ${method}: ${reply.error ?? `HTTP ${response.status}`}`);
    }
    return reply;
  };

  return {
    platform: 'slack-bot',
    textLimit: SLACK_TEXT_LIMIT,
    async sendText(text) {
      const reply = await call('chat.postMessage', { channel: config.channelId, text: slackEscape(maskChatText(text)) });
      return String(reply.ts);
    },
    async editText(messageId, text) {
      await call('chat.update', { channel: config.channelId, ts: messageId, text: slackEscape(maskChatText(text)) });
    },
    async deleteText(messageId) {
      await call('chat.delete', { channel: config.channelId, ts: messageId });
    },
  };
}
