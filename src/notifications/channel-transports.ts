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
import {
  httpRefusalScope,
  httpRetry,
  networkRetry,
  type RefusalScope,
  type RetryHint,
  SendNetworkError,
  slackRefusalScope,
  slackRetry,
} from './send-failure.js';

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
  /** The Retry-After header, when the platform sent one. */
  retryAfter?: string;
}

export type HttpClient = (request: HttpRequest) => Promise<HttpResponse>;

export type ChannelPlatform = 'telegram' | 'discord-bot' | 'slack-bot';

/** One chat that a stream writes to. Message ids are the platform's ids, as strings. */
export interface ChannelDestination {
  platform: ChannelPlatform;
  /** The chat this destination writes to: `<bot id>:<chatId>` for Telegram, the channel id otherwise. Never holds the token. */
  target: string;
  /** Longest message the platform takes, in characters; a text block is cut to it. */
  textLimit: number;
  /** `silent` asks for no notification on the chat's side; only Telegram takes the flag. */
  sendText(text: string, silent: boolean): Promise<string>;
  editText(messageId: string, text: string): Promise<void>;
  deleteText(messageId: string): Promise<void>;
  /** Typing indicator; absent where the platform has none. */
  typing?(): Promise<void>;
}

/**
 * A chat API call that did not succeed. The message holds the platform's description, never a token. `retry` says whether a repeat may be sent;
 * without it, `refusal` says whether the refusal for good covers this part only or the whole chat.
 */
export class ChannelApiError extends Error {
  constructor(message: string, readonly retry?: RetryHint, readonly refusal?: RefusalScope) {
    super(message);
  }
}

const CALL_TIMEOUT_MS = 12_000;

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
    // Before the connection is up the message cannot have reached the chat; after it, the outcome is unknown.
    let connected = false;
    // Kept as soon as the answer arrives, so a stalled or aborted body still classifies by its status and headers.
    let responseStatus: number | undefined;
    let responseRetryAfter: string | undefined;
    // Buffered body bytes, so an interrupted non-2xx reply keeps a retry delay Telegram sent only in its body.
    const chunks: Buffer[] = [];
    const retry = (): RetryHint => ({ delivered: connected || responseStatus !== undefined ? 'unknown' : 'no' });
    const settle = (error: string): void => {
      // A received non-2xx status is a known refusal: expose it with its headers and buffered body, as fetchCall does.
      if (responseStatus !== undefined && (responseStatus < 200 || responseStatus >= 300)) {
        resolve({ status: responseStatus, body: Buffer.concat(chunks).toString('utf-8'), retryAfter: responseRetryAfter });
        return;
      }
      reject(new SendNetworkError(error, retry()));
    };
    const req = httpsRequest(telegramApiRequestOptions(`${url.pathname}${url.search}`, Buffer.byteLength(body)), (res) => {
      responseStatus = res.statusCode;
      const retryAfter = res.headers?.['retry-after'];
      responseRetryAfter = typeof retryAfter === 'string' ? retryAfter : undefined;
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({ status: responseStatus ?? 0, body: Buffer.concat(chunks).toString('utf-8'), retryAfter: responseRetryAfter });
      });
      // A response that ends before its body is complete never emits end: settle on the abort instead.
      const onResponseAborted = (): void => {
        req.destroy();
        settle('Response aborted');
      };
      res.on('aborted', onResponseAborted);
      res.on('error', onResponseAborted);
      res.on('close', () => {
        if (!res.complete) onResponseAborted();
      });
    });
    req.on('socket', (socket) => {
      if (socket.connecting) socket.once('secureConnect', () => { connected = true; });
      else connected = true;
    });
    req.on('error', (error) => settle(error.message));
    req.on('timeout', () => {
      req.destroy();
      settle('Request timeout');
    });
    req.end(body);
  });
}

async function fetchCall(request: HttpRequest): Promise<HttpResponse> {
  let response: Response;
  try {
    response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.bytes ?? request.body,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch (error) {
    throw new SendNetworkError(error instanceof Error ? error.message : String(error), networkRetry(error));
  }
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    // The platform accepted the request, so the message may already be in the chat.
    if (response.status >= 200 && response.status < 300) {
      throw new SendNetworkError(error instanceof Error ? error.message : String(error), { delivered: 'unknown' });
    }
    // The status alone says whether a refused request may be repeated.
    body = '';
  }
  return { status: response.status, body, retryAfter: response.headers?.get('retry-after') ?? undefined };
}

/** Retry hint for a body that did not parse: a successful status may already have accepted the request. */
function malformedReplyRetry(status: number, response: HttpResponse): RetryHint | undefined {
  return httpRetry(status, response) ?? (status >= 200 && status < 300 ? { delivered: 'unknown' } : undefined);
}

/** Scope of a refused Slack call, as the dispatcher reads it: the HTTP status of a failed answer, otherwise the Slack error code. */
function slackCallRefusal(status: number, code: string | undefined): RefusalScope {
  return status < 200 || status >= 300 ? httpRefusalScope(status) : slackRefusalScope(code);
}

/** Retry hint for a 2xx reply whose `ok` is neither true nor false: the request may already have been accepted. */
function unrecognizedSuccessRetry(status: number, ok: boolean | undefined): RetryHint | undefined {
  return status >= 200 && status < 300 && typeof ok !== 'boolean' ? { delivered: 'unknown' } : undefined;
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

/** The bot id: the token's part before its colon. Empty for a malformed token, so the token itself never becomes a target. */
function telegramBotId(token: string): string {
  const colon = token.indexOf(':');
  return colon < 0 ? '' : token.slice(0, colon);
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
      reply = (JSON.parse(response.body) ?? {}) as TelegramReply;
    } catch {
      throw new ChannelApiError(`telegram ${method}: HTTP ${response.status}`, malformedReplyRetry(response.status, response), httpRefusalScope(response.status));
    }
    if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
      throw new ChannelApiError(
        `telegram ${method}: ${reply.description ?? `HTTP ${response.status}`}`,
        httpRetry(response.status, response) ?? unrecognizedSuccessRetry(response.status, reply.ok),
        httpRefusalScope(response.status),
      );
    }
    return reply.result;
  };

  return {
    platform: 'telegram',
    target: `${telegramBotId(config.botToken)}:${config.chatId}`,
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
    if (response.status < 200 || response.status >= 300) {
      throw new ChannelApiError(`discord ${method}: HTTP ${response.status}`, httpRetry(response.status, response), httpRefusalScope(response.status));
    }
    return response;
  };

  return {
    platform: 'discord-bot',
    target: config.channelId,
    textLimit: DISCORD_TEXT_LIMIT,
    async sendText(text) {
      const response = await send('POST', `${base}/messages`, { content: maskChatText(text), allowed_mentions: { parse: [] } });
      try {
        return String((JSON.parse(response.body) as { id: string }).id);
      } catch {
        throw new ChannelApiError(`discord POST: HTTP ${response.status}`, malformedReplyRetry(response.status, response), httpRefusalScope(response.status));
      }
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
      reply = (JSON.parse(response.body) ?? {}) as SlackReply;
    } catch {
      throw new ChannelApiError(`slack ${method}: HTTP ${response.status}`, malformedReplyRetry(response.status, response), httpRefusalScope(response.status));
    }
    if (response.status < 200 || response.status >= 300 || reply.ok !== true) {
      throw new ChannelApiError(
        `slack ${method}: ${reply.error ?? `HTTP ${response.status}`}`,
        slackRetry(reply.error, response.retryAfter) ?? httpRetry(response.status, response) ?? unrecognizedSuccessRetry(response.status, reply.ok),
        slackCallRefusal(response.status, reply.error),
      );
    }
    return reply;
  };

  return {
    platform: 'slack-bot',
    target: config.channelId,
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
