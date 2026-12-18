/**
 * Chat calls for the channel stream (E20-08): what a progress draft and a text
 * block need in one chat. Each destination wraps one configured chat. The HTTP
 * call is a parameter, so tests answer it with a fake at the HTTP level; the
 * default sends Telegram over https with the dispatcher's options (IPv4, proxy)
 * and the other platforms with fetch.
 */
import { request as httpsRequest } from 'https';
import { telegramApiRequestOptions } from './dispatcher.js';

export interface HttpRequest {
  method: 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  url: string;
  headers: Record<string, string>;
  body?: string;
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
  sendText(text: string): Promise<string>;
  editText(messageId: string, text: string): Promise<void>;
  deleteText(messageId: string): Promise<void>;
  /** Typing indicator; absent where the platform has none. */
  typing?(): Promise<void>;
}

/** A chat API call that did not succeed. The message holds the platform's description, never a token. */
export class ChannelApiError extends Error {}

const CALL_TIMEOUT_MS = 10_000;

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
    body: request.body,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  return { status: response.status, body: await response.text() };
}

interface TelegramReply {
  ok?: boolean;
  result?: unknown;
  description?: string;
}

/** A Telegram destination for one chat. Drafts are sent silently; the chat is not pinged for each edit. */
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
    async sendText(text) {
      const result = (await call('sendMessage', { chat_id: config.chatId, text, disable_notification: true })) as { message_id: number };
      return String(result.message_id);
    },
    async editText(messageId, text) {
      try {
        await call('editMessageText', { chat_id: config.chatId, message_id: Number(messageId), text });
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
