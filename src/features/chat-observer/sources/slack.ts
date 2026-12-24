import { setTimeout as delay } from 'node:timers/promises';
import { HISTORY_FAILURE_LIMIT } from '../constants.js';
import type { ChatEvent, ChatSource } from '../types.js';
import { windowKey, type ChatWindow } from '../windows.js';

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
/** Pages read per call (history or replies) and poll: 50 pages of 200 messages. */
const HISTORY_MAX_PAGES = 50;
const DAY_MS = 24 * 60 * 60_000;

export const SLACK_POLL_MS = 60_000;
/** Refusals that stop a channel for the run: it is not asked again, and it does not hold back the live run. */
const STOPPED_REASONS: ReadonlySet<SlackFailure> = new Set<SlackFailure>([
  'channel_private', 'channel_external', 'archived', 'channel_not_found', 'not_in_channel',
]);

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

/**
 * What a source has read of one channel, in epoch milliseconds: the newest top-level message and the newest message of
 * each thread. Messages at or before these times are not read again.
 */
export interface SlackChannelProgress {
  top?: number;
  /** Keyed by the thread's root timestamp. */
  threads: Record<string, number>;
}

/** Progress per channel id. */
export type SlackProgress = Record<string, SlackChannelProgress>;

interface SlackMessage {
  ts: string;
  thread_ts?: string;
  reply_count?: number;
  latest_reply?: string;
  user?: string;
  text?: string;
  subtype?: string;
}

interface SlackChannelInfo {
  id: string;
  name: string;
  is_private?: boolean;
  is_archived?: boolean;
  is_member?: boolean;
  is_ext_shared?: boolean;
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

async function channelInfo(fetchImpl: SlackFetch, token: string, id: string): Promise<SlackChannelInfo> {
  const info = await callSlack(fetchImpl, token, 'conversations.info', { channel: id });
  const channel = info.body.channel as SlackChannelInfo | undefined;
  if (!channel) throw new SlackError('api_error', { error: 'no_channel' });
  return channel;
}

/** Refuses a channel the observer never reads: private, shared with another organisation, or archived. */
function refuseUnreadable(channel: SlackChannelInfo): void {
  if (channel.is_private) throw new SlackError('channel_private', { channel: channel.name });
  if (channel.is_ext_shared) throw new SlackError('channel_external', { channel: channel.name });
  if (channel.is_archived) throw new SlackError('archived', { channel: channel.name });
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
    const channel = await channelInfo(fetchImpl, input.token, id);
    refuseUnreadable(channel);
    if (!channel.is_member) notMember.push(channel.name);
    channels.push({ id: channel.id, name: channel.name });
  }
  if (notMember.length > 0) throw new SlackError('not_in_channel', { bot_name: botName, channels: notMember });
  return { channels, botName };
}

const toMs = (ts: string): number => Math.round(Number(ts) * 1000);
const toSeconds = (ms: number): string => (ms / 1000).toFixed(6);
const byTime = (a: SlackMessage, b: SlackMessage): number => toMs(a.ts) - toMs(b.ts);
/** Subtypes that are not someone's message. File shares and broadcast replies are messages and stay. */
const SYSTEM_SUBTYPES = new Set([
  'bot_message', 'channel_join', 'channel_leave', 'channel_topic', 'channel_purpose', 'channel_name', 'channel_archive', 'channel_unarchive', 'tombstone',
]);
const isSystemMessage = (message: SlackMessage): boolean => message.subtype !== undefined && SYSTEM_SUBTYPES.has(message.subtype);

function progressOf(progress: SlackProgress, channelId: string): SlackChannelProgress {
  const existing = progress[channelId];
  if (existing) return existing;
  const created: SlackChannelProgress = { threads: {} };
  progress[channelId] = created;
  return created;
}

/** Reads every page of a cursor-paged method, up to the page cap. Slack lists each page in the order of the method. */
async function readPages(
  fetchImpl: SlackFetch,
  token: string,
  method: string,
  params: Record<string, string>,
  label: string,
  log: ((message: string) => void) | undefined,
): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = [];
  let cursor: string | undefined;
  for (let page = 1; ; page += 1) {
    const pageParams = cursor === undefined ? params : { ...params, cursor };
    const response = await callSlack(fetchImpl, token, method, pageParams);
    messages.push(...((response.body.messages as SlackMessage[] | undefined) ?? []));
    const next = (response.body.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
    if (response.body.has_more !== true || typeof next !== 'string' || next === '') break;
    if (page === HISTORY_MAX_PAGES) {
      log?.(`${label} stopped after ${HISTORY_MAX_PAGES} pages; older messages are not read.`);
      break;
    }
    cursor = next;
  }
  return messages;
}

/**
 * The events of one channel since `windowStart`: top-level messages, and each thread started inside the window with
 * its replies. A thread started before the window is not read, even when it gets replies later. `progress` is advanced
 * as events are delivered, so a message is not delivered twice in one run; the stored progress is the observer's
 * business (see SlackSource.markStored). Events go to `deliver` message by message, so a call that fails later in the
 * poll keeps the events read before it.
 */
export async function collectThreadEvents(input: {
  token: string;
  channel: SlackChannel;
  windowStart: number;
  fetch?: SlackFetch;
  progress: SlackProgress;
  deliver: (event: ChatEvent) => void;
  log?: (message: string) => void;
}): Promise<void> {
  const fetchImpl = input.fetch ?? defaultSlackFetch;
  const { channel, windowStart } = input;
  const progress = progressOf(input.progress, channel.id);

  // Delivers one stream's messages in time order. Progress moves past a message once its event is delivered, so a
  // delivery that throws is read again on the next poll; a message with no event (system message, empty text) moves it at once.
  const deliverStream = (batch: SlackMessage[], thread: string | undefined): void => {
    for (const message of batch) {
      const ts = toMs(message.ts);
      if (!isSystemMessage(message) && message.text) {
        input.deliver({
          chatId: channel.id,
          chatName: channel.name,
          thread,
          author: message.user ?? '',
          ts,
          text: message.text,
          kind: 'message',
          id: message.ts,
          direct: false,
        });
      }
      if (thread === undefined) progress.top = Math.max(progress.top ?? ts, ts);
      else progress.threads[thread] = Math.max(progress.threads[thread] ?? ts, ts);
    }
  };

  // Newest first, page by page; the reader works from the oldest.
  const history = await readPages(
    fetchImpl,
    input.token,
    'conversations.history',
    { channel: channel.id, oldest: toSeconds(windowStart), limit: String(HISTORY_LIMIT) },
    `Reading #${channel.name}`,
    input.log,
  );
  history.sort(byTime);

  for (const message of history) {
    // A reply shows at the top level too; it is read with its thread's root.
    if (message.thread_ts && message.thread_ts !== message.ts) continue;
    if (toMs(message.ts) < windowStart) continue;
    if (!message.reply_count) {
      if (isSystemMessage(message) || (progress.top !== undefined && toMs(message.ts) <= progress.top)) continue;
      deliverStream([message], undefined);
      continue;
    }
    // A thread is asked again only when Slack says it got a reply after the last one read.
    const known = progress.threads[message.ts];
    if (known !== undefined && message.latest_reply !== undefined && toMs(message.latest_reply) <= known) continue;
    let replies: SlackMessage[];
    try {
      replies = await readPages(
        fetchImpl,
        input.token,
        'conversations.replies',
        { channel: channel.id, ts: message.ts, limit: String(HISTORY_LIMIT) },
        `Reading a thread in #${channel.name}`,
        input.log,
      );
    } catch (error) {
      // Slack refuses this thread (its root was deleted, say): the threads after it are still read, and the next poll asks again.
      if (!(error instanceof SlackError) || error.reason !== 'api_error') throw error;
      input.log?.(`Skipping a thread in #${channel.name}: ${String(error.detail.error)}.`);
      continue;
    }
    replies.sort(byTime);
    deliverStream(
      replies.filter(reply => toMs(reply.ts) >= windowStart && (known === undefined || toMs(reply.ts) > known)),
      message.ts,
    );
  }
}

export interface SlackSourceOptions {
  token: string;
  channels: SlackChannel[];
  windowStart: number;
  pollMs: number;
  /** The progress saved by earlier runs of this source. */
  progress: SlackProgress;
  /** Saves the stored progress; called with a copy after each window the observer stored. */
  saveProgress: (progress: SlackProgress) => void;
  fetch?: SlackFetch;
  log: (message: string) => void;
}

/**
 * Polls the channels until `stop()`. A channel that turned private, shared with another organisation, archived or was
 * deleted or no longer has the app in it is stopped for the run and not asked again: it does not hold back the live run. A rate limit waits for the time Slack gives. Other failures are logged and the
 * next turn tries again.
 *
 * Two progress records: `read` (this run, moved as events are delivered) keeps a message from being delivered twice
 * while its window is open; `stored` (moved by markStored once the observer stored the window) is what a restart
 * resumes from. A window that was never stored is read again after a restart.
 */
export class SlackSource implements ChatSource {
  readonly id = 'slack';
  private stopped = false;
  private readonly abort = new AbortController();
  private readonly read: SlackProgress;
  private readonly stored: SlackProgress;
  /** Per chat or thread: the timestamps of messages delivered but not yet stored. */
  private readonly pending = new Map<string, Set<number>>();
  /** Per chat or thread: the newest timestamp of a stored message. */
  private readonly storedHigh = new Map<string, number>();

  constructor(private readonly options: SlackSourceOptions) {
    this.read = structuredClone(options.progress);
    this.stored = structuredClone(options.progress);
  }

  async start(onEvent: (event: ChatEvent) => void, onCaughtUp?: () => void): Promise<void> {
    const fetchImpl = this.options.fetch ?? defaultSlackFetch;
    let channels = [...this.options.channels];
    let historyRead = false;
    // Channels read without an error in some poll, and the polls each channel failed in a row.
    const readOnce = new Set<string>();
    const failures = new Map<string, number>();
    // Channels not read cleanly when the history read ends: their events are history until their first clean read.
    const late = new Set<string>();
    while (!this.stopped && channels.length > 0) {
      for (const channel of [...channels]) {
        if (this.stopped) return;
        // New events this pass delivered. A pass that delivered some made progress, so a failure after them does not count.
        let delivered = 0;
        try {
          // A channel can change while the source runs (shared with another organisation, archived), so it is checked every turn.
          refuseUnreadable(await channelInfo(fetchImpl, this.options.token, channel.id));
          await collectThreadEvents({
            token: this.options.token,
            channel,
            windowStart: this.options.windowStart,
            fetch: this.options.fetch,
            progress: this.read,
            deliver: this.track(event => {
              delivered += 1;
              onEvent(late.has(channel.id) ? { ...event, history: true } : event);
            }),
            log: this.options.log,
          });
          readOnce.add(channel.id);
          late.delete(channel.id);
          failures.delete(channel.id);
        } catch (error) {
          if (delivered > 0) failures.delete(channel.id);
          else failures.set(channel.id, (failures.get(channel.id) ?? 0) + 1);
          if (!(error instanceof SlackError)) {
            // A network error, a timeout or a body that is not JSON: the next turn tries again.
            this.options.log(`Reading #${channel.name} failed: ${error instanceof Error ? error.message : String(error)}.`);
          } else if (error.reason === 'rate_limited') {
            const seconds = Number(error.detail.retry_after_s) || this.options.pollMs / 1000;
            this.options.log(`Slack limited the reads; waiting ${seconds}s.`);
            await this.sleep(seconds * 1000);
          } else if (STOPPED_REASONS.has(error.reason)) {
            this.options.log(error.reason === 'not_in_channel'
              ? `Stopped #${channel.name}: the app is not in it. Invite the app and restart the source to read it.`
              : `Stopped #${channel.name}: ${error.reason}.`);
            channels = channels.filter(candidate => candidate.id !== channel.id);
          } else {
            this.options.log(`Reading #${channel.name} failed: ${error.reason}.`);
          }
        }
      }
      // The history is read once every channel still polled was read without an error, or failed HISTORY_FAILURE_LIMIT polls in a row: what comes after is live. A stop does not count.
      const settled = channels.every(channel => readOnce.has(channel.id) || (failures.get(channel.id) ?? 0) >= HISTORY_FAILURE_LIMIT);
      if (settled && !this.stopped && !historyRead) {
        historyRead = true;
        for (const channel of channels) if (!readOnce.has(channel.id)) late.add(channel.id);
        onCaughtUp?.();
      }
      if (!this.stopped) await this.sleep(this.options.pollMs);
    }
  }

  /**
   * Moves the stored progress for a window the observer stored, and saves it. A message counts as read only when its
   * window is stored: while an earlier message of the same chat or thread is unstored (its write failed, or the window
   * was dropped), the progress stays just below it, so a restart reads it again.
   */
  markStored(window: ChatWindow): void {
    const key = windowKey(window);
    const pending = this.pending.get(key) ?? new Set<number>();
    for (const line of window.lines) {
      if (line.kind !== 'message') continue;
      pending.delete(line.ts);
      this.storedHigh.set(key, Math.max(this.storedHigh.get(key) ?? line.ts, line.ts));
    }
    const reached = pending.size > 0 ? Math.min(...pending) - 1 : this.storedHigh.get(key);
    if (reached !== undefined) {
      const progress = progressOf(this.stored, window.chatId);
      if (window.thread === undefined) progress.top = Math.max(progress.top ?? reached, reached);
      else progress.threads[window.thread] = Math.max(progress.threads[window.thread] ?? reached, reached);
    }
    this.options.saveProgress(structuredClone(this.stored));
  }

  /** Records each delivered message as read but not yet stored, then passes the event on. */
  private track(onEvent: (event: ChatEvent) => void): (event: ChatEvent) => void {
    return event => {
      const key = windowKey(event);
      const pending = this.pending.get(key) ?? new Set<number>();
      pending.add(event.ts);
      this.pending.set(key, pending);
      onEvent(event);
    };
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
