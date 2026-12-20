import { setTimeout as delay } from 'node:timers/promises';
import type { ChatEvent, ChatSource } from '../types.js';

/**
 * Public Slack channels through an internal app's bot token. The app is invited to each channel by hand; the observer
 * reads only public channels the app is in, and their threads from the window the source was added with. Scope rules
 * and refusal codes follow loom docs/guides/slack-channels.md (Apache-2.0).
 */

const SLACK_API = 'https://slack.com/api';
const REQUEST_TIMEOUT_MS = 15_000;
/** Scopes the observer needs to read history and channel names. */
const REQUIRED_SCOPES = ['channels:history', 'channels:read'];
/** Scopes it may hold besides the required ones; any other scope is refused. */
const OPTIONAL_SCOPES = ['users:read', 'users:read.email', 'reactions:read'];
const ALLOWED_SCOPES = new Set([...REQUIRED_SCOPES, ...OPTIONAL_SCOPES]);
const HISTORY_LIMIT = 200;
/** Pages of history read per channel and poll: 50 pages of 200 messages. */
const HISTORY_MAX_PAGES = 50;
const DAY_MS = 24 * 60 * 60_000;

export const SLACK_POLL_MS = 60_000;

export type SlackFailure =
  | 'scope_refused'
  | 'scope_missing'
  | 'scopes_unknown'
  | 'org_install'
  | 'rotating_token'
  | 'not_a_bot_token'
  | 'token_rejected'
  | 'channel_private'
  | 'channel_external'
  | 'channel_not_found'
  | 'archived'
  | 'not_in_channel'
  | 'rate_limited'
  | 'api_error';

export class SlackError extends Error {
  constructor(readonly reason: SlackFailure, readonly detail: Record<string, unknown> = {}) {
    super(reason);
    this.name = 'SlackError';
  }
}

export interface SlackResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export type SlackFetch = (url: string, init: { method: 'GET'; headers: Record<string, string> }) => Promise<SlackResponse>;

export interface SlackChannel {
  id: string;
  name: string;
}

export interface SlackCheck {
  channels: SlackChannel[];
  botName: string;
}

interface SlackMessage {
  ts: string;
  thread_ts?: string;
  reply_count?: number;
  user?: string;
  text?: string;
  subtype?: string;
}

const defaultSlackFetch: SlackFetch = async (url, init) => {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  return {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    json: () => response.json(),
  };
};

/** One Web API call. Throws SlackError for a rate limit, a refused call or an API error. */
async function callSlack(
  fetchImpl: SlackFetch,
  token: string,
  method: string,
  params: Record<string, string>,
): Promise<{ body: Record<string, unknown>; scopes: string | null }> {
  const url = new URL(`${SLACK_API}/${method}`);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const response = await fetchImpl(url.toString(), { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 429) {
    throw new SlackError('rate_limited', { retry_after_s: Number(response.headers.get('retry-after') ?? '0') });
  }
  const body = (await response.json()) as Record<string, unknown>;
  if (body.ok !== true) throw apiError(typeof body.error === 'string' ? body.error : 'unknown');
  return { body, scopes: response.headers.get('x-oauth-scopes') };
}

function apiError(code: string): SlackError {
  switch (code) {
    case 'channel_not_found':
      return new SlackError('channel_not_found');
    case 'not_in_channel':
      return new SlackError('not_in_channel');
    case 'ratelimited':
      return new SlackError('rate_limited', { retry_after_s: 0 });
    case 'invalid_auth':
    case 'not_authed':
    case 'token_revoked':
    case 'account_inactive':
      return new SlackError('token_rejected', { error: code });
    default:
      return new SlackError('api_error', { error: code });
  }
}

/**
 * Checks the token and the channels before a source is added or a turn reads: token kind, scopes, installation, and
 * each channel's visibility and membership. Sends nothing to Slack when the token kind is already wrong.
 */
export async function checkSlackSource(input: { token: string; channelIds: string[]; fetch?: SlackFetch }): Promise<SlackCheck> {
  const fetchImpl = input.fetch ?? defaultSlackFetch;
  if (input.token.startsWith('xoxe.')) throw new SlackError('rotating_token');
  if (!input.token.startsWith('xoxb-')) throw new SlackError('not_a_bot_token');

  const auth = await callSlack(fetchImpl, input.token, 'auth.test', {});
  if (auth.body.is_enterprise_install === true) throw new SlackError('org_install');
  if (auth.scopes === null) throw new SlackError('scopes_unknown');
  const scopes = auth.scopes.split(',').map(scope => scope.trim()).filter(scope => scope.length > 0);
  for (const scope of scopes) {
    if (!ALLOWED_SCOPES.has(scope)) throw new SlackError('scope_refused', { scope });
  }
  for (const required of REQUIRED_SCOPES) {
    if (!scopes.includes(required)) throw new SlackError('scope_missing', { scope: required });
  }
  const botName = typeof auth.body.user === 'string' ? auth.body.user : '';

  const channels: SlackChannel[] = [];
  const notMember: string[] = [];
  for (const id of input.channelIds) {
    const info = await callSlack(fetchImpl, input.token, 'conversations.info', { channel: id });
    const channel = info.body.channel as { id: string; name: string; is_private?: boolean; is_archived?: boolean; is_member?: boolean; is_ext_shared?: boolean };
    if (channel.is_private) throw new SlackError('channel_private', { channel: channel.name });
    if (channel.is_ext_shared) throw new SlackError('channel_external', { channel: channel.name });
    if (channel.is_archived) throw new SlackError('archived', { channel: channel.name });
    if (!channel.is_member) notMember.push(channel.name);
    channels.push({ id: channel.id, name: channel.name });
  }
  if (notMember.length > 0) throw new SlackError('not_in_channel', { bot_name: botName, channels: notMember });
  return { channels, botName };
}

const toMs = (ts: string): number => Math.round(Number(ts) * 1000);
const toSeconds = (ms: number): string => (ms / 1000).toFixed(6);
/** Subtypes that are not someone's message. File shares and broadcast replies are messages and stay. */
const SYSTEM_SUBTYPES = new Set([
  'bot_message', 'channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'channel_archive', 'channel_unarchive', 'tombstone',
]);
const isSystemMessage = (message: SlackMessage): boolean => message.subtype !== undefined && SYSTEM_SUBTYPES.has(message.subtype);

/**
 * The events of one channel since `windowStart`: top-level messages, and each thread started inside the window with
 * its replies. A thread started before the window is not read, even when it gets replies later. `seen` keeps an
 * event from being sent twice across turns. Events go to `deliver` message by message, so a call that fails later in
 * the poll keeps the events read before it.
 */
export async function collectThreadEvents(input: {
  token: string;
  channel: SlackChannel;
  windowStart: number;
  fetch?: SlackFetch;
  seen: Set<string>;
  deliver: (event: ChatEvent) => void;
  log?: (message: string) => void;
}): Promise<void> {
  const fetchImpl = input.fetch ?? defaultSlackFetch;
  const { channel, windowStart } = input;
  // Newest first, page by page; the reader works from the oldest.
  const messages: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 1; ; page += 1) {
    const params: Record<string, string> = { channel: channel.id, oldest: toSeconds(windowStart), limit: String(HISTORY_LIMIT) };
    if (cursor !== undefined) params.cursor = cursor;
    const history = await callSlack(fetchImpl, input.token, 'conversations.history', params);
    messages.push(...((history.body.messages as SlackMessage[] | undefined) ?? []));
    const next = (history.body.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
    if (history.body.has_more !== true || typeof next !== 'string' || next === '') break;
    if (page === HISTORY_MAX_PAGES) {
      input.log?.(`Reading #${channel.name} stopped after ${HISTORY_MAX_PAGES} pages; older messages are not read.`);
      break;
    }
    cursor = next;
  }
  messages.reverse();
  // A message's events are delivered once its replies call has succeeded; each key joins `seen` when its event is delivered.
  const emit = (batch: SlackMessage[], thread: string | undefined): void => {
    for (const message of batch) {
      // A top-level message and the same message read inside its thread are two events, so the key carries the thread.
      const key = `${channel.id}:${thread ?? ''}:${message.ts}`;
      if (input.seen.has(key) || !message.text) continue;
      input.deliver({
        chatId: channel.id,
        chatName: channel.name,
        thread,
        author: message.user ?? '',
        ts: toMs(message.ts),
        text: message.text,
        kind: 'message',
        id: message.ts,
        direct: false,
      });
      // Marked seen only once delivered: an event whose delivery throws is read again on the next poll.
      input.seen.add(key);
    }
  };

  for (const message of messages) {
    if (isSystemMessage(message) || toMs(message.ts) < windowStart) continue;
    // Replies come with their thread's root; a reply that shows at the top level is skipped here.
    if (message.thread_ts && message.thread_ts !== message.ts) continue;
    if (!message.reply_count || message.reply_count === 0) {
      emit([message], undefined);
      continue;
    }
    let replies: { body: Record<string, unknown> };
    try {
      replies = await callSlack(fetchImpl, input.token, 'conversations.replies', { channel: channel.id, ts: message.ts });
    } catch (error) {
      // Slack refuses this thread (its root was deleted, say): the threads after it are still read, and the next poll asks again.
      if (!(error instanceof SlackError) || error.reason !== 'api_error') throw error;
      input.log?.(`Skipping a thread in #${channel.name}: ${String(error.detail.error)}.`);
      continue;
    }
    emit(
      ((replies.body.messages as SlackMessage[] | undefined) ?? []).filter(reply => !isSystemMessage(reply) && toMs(reply.ts) >= windowStart),
      message.ts,
    );
  }
}

export interface SlackSourceOptions {
  token: string;
  channels: SlackChannel[];
  windowStart: number;
  pollMs: number;
  fetch?: SlackFetch;
  log: (message: string) => void;
}

/**
 * Polls the channels until `stop()`. A channel that turned private, was archived or was deleted is stopped and not
 * asked again. A rate limit waits for the time Slack gives. Other failures are logged and the next turn tries again.
 */
export class SlackSource implements ChatSource {
  readonly id = 'slack';
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly seen = new Set<string>();

  constructor(private readonly options: SlackSourceOptions) {}

  async start(onEvent: (event: ChatEvent) => void): Promise<void> {
    let channels = [...this.options.channels];
    while (!this.stopped && channels.length > 0) {
      for (const channel of [...channels]) {
        if (this.stopped) return;
        try {
          await collectThreadEvents({
            token: this.options.token,
            channel,
            windowStart: this.options.windowStart,
            fetch: this.options.fetch,
            seen: this.seen,
            deliver: onEvent,
            log: this.options.log,
          });
        } catch (error) {
          if (!(error instanceof SlackError)) {
            // A network error, a timeout or a body that is not JSON: the next turn tries again.
            this.options.log(`Reading #${channel.name} failed: ${error instanceof Error ? error.message : String(error)}.`);
          } else if (error.reason === 'rate_limited') {
            const seconds = Number(error.detail.retry_after_s) || this.options.pollMs / 1000;
            this.options.log(`Slack limited the reads; waiting ${seconds}s.`);
            await this.sleep(seconds * 1000);
          } else if (error.reason === 'channel_private' || error.reason === 'archived' || error.reason === 'channel_not_found') {
            this.options.log(`Stopped #${channel.name}: ${error.reason}.`);
            channels = channels.filter(candidate => candidate.id !== channel.id);
          } else if (error.reason === 'not_in_channel') {
            this.options.log(`Not reading #${channel.name}: invite the app to the channel.`);
          } else {
            this.options.log(`Reading #${channel.name} failed: ${error.reason}.`);
          }
        }
      }
      if (!this.stopped) await this.sleep(this.options.pollMs);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
  }

  private async sleep(ms: number): Promise<void> {
    try {
      await delay(ms, undefined, { signal: this.abort.signal });
    } catch {
      // Stopped: the loop checks the flag.
    }
  }
}

/** The window a source reads back to: its add time less `backfillDays`. */
export function windowStartOf(addedAtMs: number, backfillDays: number): number {
  return addedAtMs - backfillDays * DAY_MS;
}
