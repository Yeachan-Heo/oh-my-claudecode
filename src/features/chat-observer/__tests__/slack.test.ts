import { createHash } from 'node:crypto';
import { mkdtempSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectThreadEvents, checkSlackSource, SlackError, SlackSource, windowStartOf, type SlackFetch, type SlackProgress, type SlackResponse } from '../sources/slack.js';
import { readSlackProgress, runSlackAdd, slackNotice, writeSlackProgress } from '../sources/slack-add.js';
import { ChatObserver, runSource } from '../observer.js';
import { DEFAULT_WINDOW_OPTIONS, type ChatWindow } from '../windows.js';
import type { ChatEvent } from '../types.js';

const BOT_TOKEN = 'xoxb-1-test-token';
const READ_SCOPES = 'channels:history,channels:read,users:read';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'slack-observer-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Route {
  status?: number;
  body: unknown;
  scopes?: string | null;
  retryAfter?: string;
}

// A fake Slack Web API keyed by the method name. A route can be a function of the request URL.
function slackApi(routes: Record<string, Route | ((url: URL) => Route)>): { fetch: SlackFetch; calls: string[]; authorizations: string[] } {
  const calls: string[] = [];
  const authorizations: string[] = [];
  const fetch: SlackFetch = async (rawUrl, init): Promise<SlackResponse> => {
    const url = new URL(rawUrl);
    const method = url.pathname.replace('/api/', '');
    calls.push(`${method}${url.search}`);
    authorizations.push(init.headers.Authorization);
    const entry = routes[method];
    const route = typeof entry === 'function' ? entry(url) : entry;
    if (!route) throw new Error(`no fake route for ${method}`);
    const headers = new Map<string, string>();
    if (route.scopes !== null && route.scopes !== undefined) headers.set('x-oauth-scopes', route.scopes);
    if (route.retryAfter) headers.set('retry-after', route.retryAfter);
    return {
      ok: (route.status ?? 200) < 400,
      status: route.status ?? 200,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      json: async () => route.body,
    };
  };
  return { fetch, calls, authorizations };
}

// What collectThreadEvents delivers for one call, in order.
async function collect(input: Omit<Parameters<typeof collectThreadEvents>[0], 'deliver'>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = [];
  await collectThreadEvents({ ...input, deliver: event => events.push(event) });
  return events;
}

const publicChannel = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  ok: true,
  channel: { id, name, is_private: false, is_archived: false, is_member: true, is_ext_shared: false, ...extra },
});

const authOk = { ok: true, user: 'omc-bot', team_id: 'T1', is_enterprise_install: false };

async function until(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

describe('saving the progress of a Slack source', () => {
  it('replaces the progress file by a rename, so the file is never cut in place', () => {
    const file = join(dir, 'progress.json');
    writeSlackProgress(file, 'team', '2026-12-01T00:00:00.000Z', {});
    const before = statSync(file).ino;

    writeSlackProgress(file, 'other', '2026-12-02T00:00:00.000Z', {});
    expect(statSync(file).ino).not.toBe(before);
    expect(readFileSync(file, 'utf8')).toContain('"other"');
    expect(readdirSync(dir)).toEqual(['progress.json']);
  });
});

describe('a live Slack source after its history read', () => {
  it('hands a quiet window over on the wall clock while the source stays silent', async () => {
    // The message is a minute old: once the history is read, the wall clock sees the chat quiet.
    const messageTs = String((Date.now() - 60_000) / 1000);
    const handled: ChatWindow[] = [];
    let served = false;
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        // The first read has the message; every later poll is silent.
        const messages = served ? [] : [{ ts: messageTs, user: 'U1', text: 'We ship on Friday' }];
        served = true;
        return { body: { ok: true, has_more: false, messages } };
      },
    });
    const observer = new ChatObserver({
      sourceId: 'slack',
      windows: { ...DEFAULT_WINDOW_OPTIONS, quietMs: 10_000 },
      includeDirect: false,
      onlyChats: [],
      handle: async window => {
        handled.push(window);
      },
      log: () => {},
    });
    const source = new SlackSource({
      token: BOT_TOKEN,
      channels: [{ id: 'C1', name: 'general' }],
      windowStart: 0,
      pollMs: 5,
      progress: {},
      saveProgress: () => {},
      fetch,
      log: () => {},
    });
    const run = runSource(source, observer, { replay: true, tickMs: 5 });
    // Checked before stop(): the window must be handed over while the source is still running.
    await until(() => handled.length > 0);
    expect(handled[0].chatId).toBe('C1');
    expect(handled[0].lines).toHaveLength(1);
    await source.stop();
    await run;
  });

  it('stores a thread window under its thread, and leaves the channel top where it was', () => {
    const saved: SlackProgress[] = [];
    const root = '1734516000.000100';
    const { fetch } = slackApi({});
    const source = new SlackSource({
      token: BOT_TOKEN,
      channels: [{ id: 'C1', name: 'general' }],
      windowStart: 0,
      pollMs: 5,
      progress: {},
      saveProgress: progress => saved.push(progress),
      fetch,
      log: () => {},
    });
    source.markStored({
      key: JSON.stringify(['C1', root]),
      chatId: 'C1',
      chatName: 'general',
      thread: root,
      direct: false,
      conversation: 1,
      openedAt: 1_734_516_060_000,
      lines: [{ id: 'r1', ts: 1_734_516_060_000, author: 'U2', kind: 'message', text: 'Reply' }],
    });
    const stored = saved[saved.length - 1];
    expect(stored.C1.top).toBeUndefined();
    expect(stored.C1.threads[root]).toBeDefined();
  });

  it('keeps the progress below a message whose window was never stored', async () => {
    const saved: SlackProgress[] = [];
    const events: ChatEvent[] = [];
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': { body: { ok: true, has_more: false, messages: [{ ts: '1000.000000', user: 'U1', text: 'first' }, { ts: '2000.000000', user: 'U1', text: 'second' }] } },
    });
    const source = new SlackSource({
      token: BOT_TOKEN,
      channels: [{ id: 'C1', name: 'general' }],
      windowStart: 0,
      pollMs: 5,
      progress: {},
      saveProgress: progress => saved.push(progress),
      fetch,
      log: () => {},
    });
    const run = source.start(event => events.push(event));
    await until(() => events.length >= 2);
    await source.stop();
    await run;
    const window = (line: ChatEvent): ChatWindow => ({
      key: JSON.stringify(['C1', null]),
      chatId: 'C1',
      chatName: 'general',
      direct: false,
      conversation: 1,
      openedAt: line.ts,
      lines: [{ id: line.id, ts: line.ts, author: line.author, kind: 'message', text: line.text }],
    });
    const [first, second] = events;
    // The later window is stored first; the earlier one (its write failed) is still unstored.
    source.markStored(window(second));
    expect(saved[saved.length - 1].C1.top).toBe(first.ts - 1);
    source.markStored(window(first));
    expect(saved[saved.length - 1].C1.top).toBe(second.ts);
  });
});

describe('Slack token and channel checks', () => {
  it('accepts a bot token with read scopes and public channels the app is in', async () => {
    const { fetch } = slackApi({
      'auth.test': { body: authOk, scopes: READ_SCOPES },
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel')!, 'general') }),
    });
    const check = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch });
    expect(check.channels).toEqual([{ id: 'C1', name: 'general' }]);
    expect(check.botName).toBe('omc-bot');
  });

  it('refuses a scope outside the read set, such as chat:write', async () => {
    const { fetch } = slackApi({ 'auth.test': { body: authOk, scopes: `${READ_SCOPES},chat:write` } });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SlackError);
    expect((failure as SlackError).reason).toBe('scope_refused');
    expect((failure as SlackError).detail).toEqual({ scope: 'chat:write' });
  });

  it('refuses a token without channels:history', async () => {
    const { fetch } = slackApi({ 'auth.test': { body: authOk, scopes: 'channels:read' } });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('scope_missing');
    expect((failure as SlackError).detail).toEqual({ scope: 'channels:history' });
  });

  it('refuses a user token without asking Slack anything', async () => {
    const { fetch, calls } = slackApi({});
    const failure = await checkSlackSource({ token: 'xoxp-1-user', channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('not_a_bot_token');
    expect(calls).toEqual([]);
  });

  it('refuses a rotating bot token', async () => {
    const { fetch, calls } = slackApi({});
    const failure = await checkSlackSource({ token: 'xoxe.xoxb-1-rotating', channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('rotating_token');
    expect(calls).toEqual([]);
  });

  it('refuses an app installed for a whole organisation', async () => {
    const { fetch } = slackApi({ 'auth.test': { body: { ...authOk, is_enterprise_install: true }, scopes: READ_SCOPES } });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('org_install');
  });

  it('refuses when Slack does not say which scopes the token holds', async () => {
    const { fetch } = slackApi({ 'auth.test': { body: authOk, scopes: null } });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('scopes_unknown');
  });

  it('refuses a private channel', async () => {
    const { fetch } = slackApi({
      'auth.test': { body: authOk, scopes: READ_SCOPES },
      'conversations.info': { body: publicChannel('G1', 'secret', { is_private: true }) },
    });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['G1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('channel_private');
  });

  it.each([
    ['is_ext_shared', 'channel_external'],
    ['is_archived', 'archived'],
  ])('refuses a channel with %s set', async (flag, reason) => {
    const { fetch } = slackApi({
      'auth.test': { body: authOk, scopes: READ_SCOPES },
      'conversations.info': { body: publicChannel('C1', 'general', { [flag]: true }) },
    });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe(reason);
  });

  it('names the bot to invite when the app is not in a channel', async () => {
    const { fetch } = slackApi({
      'auth.test': { body: authOk, scopes: READ_SCOPES },
      'conversations.info': { body: publicChannel('C1', 'general', { is_member: false }) },
    });
    const failure = await checkSlackSource({ token: BOT_TOKEN, channelIds: ['C1'], fetch }).catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('not_in_channel');
    expect((failure as SlackError).detail).toEqual({ bot_name: 'omc-bot', channels: ['general'] });
  });
});

describe('Slack threads', () => {
  it('starts the window the backfill days before the add time', () => {
    const added = Date.parse('2026-12-18T10:00:00Z');
    expect(windowStartOf(added, 0)).toBe(added);
    expect(windowStartOf(added, 30)).toBe(Date.parse('2026-11-18T10:00:00Z'));
  });

  it('sends the bot token, and the window start in seconds', async () => {
    const { fetch, calls, authorizations } = slackApi({ 'conversations.history': { body: { ok: true, messages: [] } } });
    await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress: {} });
    expect(authorizations).toEqual([`Bearer ${BOT_TOKEN}`]);
    expect(calls).toEqual(['conversations.history?channel=C1&oldest=1734510000.000000&limit=200']);
  });

  it('keeps every page of a thread, not only its first', async () => {
    const root = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 2, user: 'U1', text: 'Long thread' };
    const { fetch, calls } = slackApi({
      'conversations.history': { body: { ok: true, messages: [root] } },
      'conversations.replies': (url) => (url.searchParams.get('cursor') === 'page-2'
        ? { body: { ok: true, messages: [{ ts: '1734516200.000100', thread_ts: root.ts, user: 'U2', text: 'Late reply' }], has_more: false } }
        : { body: { ok: true, messages: [root, { ts: '1734516100.000100', thread_ts: root.ts, user: 'U2', text: 'Early reply' }], has_more: true, response_metadata: { next_cursor: 'page-2' } } }),
    });
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress: {} });
    expect(events.map(event => event.text)).toEqual(['Long thread', 'Early reply', 'Late reply']);
    expect(calls.filter(call => call.startsWith('conversations.replies'))).toHaveLength(2);
  });

  it('asks Slack for a thread again only when its latest reply moved', async () => {
    const root = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, latest_reply: '1734516060.000100', user: 'U1', text: 'Thread' };
    const { fetch, calls } = slackApi({
      'conversations.history': { body: { ok: true, messages: [root] } },
      'conversations.replies': { body: { ok: true, messages: [root, { ts: '1734516060.000100', thread_ts: root.ts, user: 'U2', text: 'Reply' }] } },
    });
    const progress: SlackProgress = {};
    const input = { token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress };
    expect((await collect(input)).map(event => event.text)).toEqual(['Thread', 'Reply']);
    expect(await collect(input)).toEqual([]);
    expect(calls.filter(call => call.startsWith('conversations.replies'))).toHaveLength(1);
  });

  it('reads a thread again when its latest reply moved, and delivers only the new reply', async () => {
    const root = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, latest_reply: '1734516060.000100', user: 'U1', text: 'Thread' };
    const reply = { ts: '1734516060.000100', thread_ts: root.ts, user: 'U2', text: 'Reply' };
    const later = { ts: '1734516600.000100', thread_ts: root.ts, user: 'U3', text: 'Later reply' };
    let current = { ...root };
    let replies: unknown[] = [root, reply];
    const { fetch, calls } = slackApi({
      'conversations.history': () => ({ body: { ok: true, messages: [current] } }),
      'conversations.replies': () => ({ body: { ok: true, messages: replies } }),
    });
    const progress: SlackProgress = {};
    const input = { token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress };
    expect((await collect(input)).map(event => event.text)).toEqual(['Thread', 'Reply']);
    expect(await collect(input)).toEqual([]);

    current = { ...root, reply_count: 2, latest_reply: later.ts };
    replies = [root, reply, later];
    expect((await collect(input)).map(event => event.text)).toEqual(['Later reply']);
    expect(calls.filter(call => call.startsWith('conversations.replies'))).toHaveLength(2);
  });

  it('reads the replies of a thread whose root is a bot message, and not the root', async () => {
    const root = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, subtype: 'bot_message', text: 'Alert: disk full' };
    const { fetch } = slackApi({
      'conversations.history': { body: { ok: true, messages: [root] } },
      'conversations.replies': { body: { ok: true, messages: [root, { ts: '1734516060.000100', thread_ts: root.ts, user: 'U1', text: 'On it' }] } },
    });
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress: {} });
    expect(events.map(event => event.text)).toEqual(['On it']);
  });

  it('reads the threads started inside the window and none started before it', async () => {
    const windowStart = 1_734_510_000_000;
    const roots = [
      { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, user: 'U1', text: 'Decision: ship Friday' },
      { ts: '1734000000.000100', thread_ts: '1734000000.000100', reply_count: 1, user: 'U2', text: 'Old thread' },
      { ts: '1734520000.000100', thread_ts: '1734520000.000100', reply_count: 1, user: 'U3', text: 'Who owns the rollout?' },
    ];
    const { fetch } = slackApi({
      'conversations.history': { body: { ok: true, messages: roots } },
      'conversations.replies': (url) => {
        const root = roots.find(message => message.ts === url.searchParams.get('ts'))!;
        return { body: { ok: true, messages: [root, { ts: String(Number(root.ts) + 60), thread_ts: root.ts, user: 'U9', text: 'Reply' }] } };
      },
    });
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart, fetch, progress: {} });
    const threads = new Set(events.map(event => event.thread));
    expect([...threads].sort()).toEqual(['1734516000.000100', '1734520000.000100']);

    const windows: ChatWindow[] = [];
    const observer = new ChatObserver({
      sourceId: 'slack',
      windows: DEFAULT_WINDOW_OPTIONS,
      includeDirect: false,
      onlyChats: [],
      handle: async window => {
        windows.push(window);
      },
      log: () => {},
    });
    for (const event of events) observer.accept(event, event.ts);
    observer.drain();
    await observer.settle();
    expect(windows).toHaveLength(2);
  });

  it('keeps every page of the history, not only the newest 200 messages', async () => {
    const page1 = [{ ts: '1734516300.000100', user: 'U1', text: 'Newest' }, { ts: '1734516200.000100', user: 'U1', text: 'Middle' }];
    const page2 = [{ ts: '1734516100.000100', user: 'U2', text: 'Oldest' }];
    const { fetch, calls } = slackApi({
      'conversations.history': (url) => (url.searchParams.get('cursor') === 'next-1'
        ? { body: { ok: true, messages: page2, has_more: false, response_metadata: { next_cursor: '' } } }
        : { body: { ok: true, messages: page1, has_more: true, response_metadata: { next_cursor: 'next-1' } } }),
    });
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress: {} });
    expect(events.map(event => event.text)).toEqual(['Oldest', 'Middle', 'Newest']);
    expect(calls.filter(call => call.startsWith('conversations.history'))).toHaveLength(2);
  });

  it('stops at the page cap and logs that older messages are not read', async () => {
    const { fetch, calls } = slackApi({
      'conversations.history': { body: { ok: true, messages: [], has_more: true, response_metadata: { next_cursor: 'more' } } },
    });
    const logs: string[] = [];
    await collect({
      token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, progress: {}, log: message => logs.push(message),
    });
    // 50 is the page cap of the history reader.
    expect(calls.filter(call => call.startsWith('conversations.history'))).toHaveLength(50);
    expect(logs.join('\n')).toContain('stopped after 50 pages');
  });

  it('keeps the threads read before a failing call, and reads the failed one on the next poll', async () => {
    const channel = { id: 'C1', name: 'general' };
    const windowStart = 1_734_510_000_000;
    const first = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, user: 'U1', text: 'First thread' };
    const second = { ts: '1734517000.000100', thread_ts: '1734517000.000100', reply_count: 1, user: 'U2', text: 'Second thread' };
    // Slack lists the newest first; the reader works from the oldest.
    const history = { body: { ok: true, messages: [second, first] } };
    const replies = (url: URL) => ({ body: { ok: true, messages: [url.searchParams.get('ts') === first.ts ? first : second] } });
    const progress: SlackProgress = {};

    const limited = slackApi({
      'conversations.history': history,
      'conversations.replies': (url) => (url.searchParams.get('ts') === second.ts ? { status: 429, body: {}, retryAfter: '1' } : replies(url)),
    });
    const delivered: ChatEvent[] = [];
    await expect(collectThreadEvents({ token: BOT_TOKEN, channel, windowStart, fetch: limited.fetch, progress, deliver: event => delivered.push(event) }))
      .rejects.toBeInstanceOf(SlackError);
    expect(delivered.map(event => event.text)).toEqual(['First thread']);

    const healthy = slackApi({ 'conversations.history': history, 'conversations.replies': replies });
    const events = await collect({ token: BOT_TOKEN, channel, windowStart, fetch: healthy.fetch, progress });
    expect(events.map(event => event.text)).toEqual(['Second thread']);
  });

  it('skips a thread Slack refuses, so the threads after it are still read, once', async () => {
    const channel = { id: 'C1', name: 'general' };
    const windowStart = 1_734_510_000_000;
    const first = { ts: '1734516000.000100', thread_ts: '1734516000.000100', reply_count: 1, user: 'U1', text: 'First thread' };
    const second = { ts: '1734517000.000100', thread_ts: '1734517000.000100', reply_count: 1, user: 'U2', text: 'Deleted root' };
    const third = { ts: '1734518000.000100', thread_ts: '1734518000.000100', reply_count: 1, user: 'U3', text: 'Third thread' };
    // Slack lists the newest first; the reader works from the oldest.
    const { fetch } = slackApi({
      'conversations.history': { body: { ok: true, messages: [third, second, first] } },
      'conversations.replies': (url) => (url.searchParams.get('ts') === second.ts
        ? { body: { ok: false, error: 'thread_not_found' } }
        : { body: { ok: true, messages: [url.searchParams.get('ts') === first.ts ? first : third] } }),
    });
    const progress: SlackProgress = {};
    const logs: string[] = [];
    const poll = () => collect({ token: BOT_TOKEN, channel, windowStart, fetch, progress, log: message => logs.push(message) });

    expect((await poll()).map(event => event.text)).toEqual(['First thread', 'Third thread']);
    expect(await poll()).toEqual([]);
    expect(logs.join('\n')).toContain('thread_not_found');
  });

  it('keeps polling after a network error, which is not a Slack error', async () => {
    let calls = 0;
    const fetch: SlackFetch = async (rawUrl): Promise<SlackResponse> => {
      const method = new URL(rawUrl).pathname.replace('/api/', '');
      calls += 1;
      if (method === 'conversations.history' && calls === 2) throw new TypeError('fetch failed');
      const body = method === 'conversations.info'
        ? { ok: true, channel: { id: 'C1', name: 'general', is_member: true } }
        : { ok: true, messages: [{ ts: '1734516000.000100', user: 'U1', text: 'Still here' }] };
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
    };
    const logs: string[] = [];
    const events: ChatEvent[] = [];
    const source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: message => logs.push(message),
    });
    await source.start(event => {
      events.push(event);
      void source.stop();
    });
    expect(events.map(event => event.text)).toEqual(['Still here']);
    expect(logs.some(message => message.includes('fetch failed'))).toBe(true);
  });

  it('calls onCaughtUp only after a whole pass read every channel, so a rate-limited backfill is read before the live run', async () => {
    const trace: string[] = [];
    let history = 0;
    let source: SlackSource | undefined;
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        history += 1;
        if (history === 1) return { status: 429, body: {}, retryAfter: '0' };
        if (history === 2) return { body: { ok: true, messages: [{ ts: '1734516100.000100', user: 'U1', text: 'Read late' }] } };
        void source?.stop();
        return { body: { ok: true, messages: [] } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(event => trace.push(event.text), () => trace.push('caught-up'));
    expect(trace).toEqual(['Read late', 'caught-up']);
  });

  it('does not count a pass that delivered a new thread towards the failure limit, so the history read waits for the clean pass', async () => {
    // Each of the first three passes reads one new thread and then Slack limits the next one; the fourth pass is clean.
    const threads = [1, 2, 3, 4].map(i => ({ ts: `${1734516000 + i}.000100`, thread_ts: `${1734516000 + i}.000100`, reply_count: 1, user: 'U1', text: `Thread ${i}` }));
    let pass = 0;
    const trace: string[] = [];
    let source: SlackSource | undefined;
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        pass += 1;
        // Newest first; the reader works from the oldest.
        return { body: { ok: true, has_more: false, messages: [...threads].reverse() } };
      },
      'conversations.replies': (url) => {
        const ts = url.searchParams.get('ts');
        if (pass <= 3 && ts === threads[pass].ts) return { status: 429, body: {}, retryAfter: '0' };
        return { body: { ok: true, messages: threads.filter(thread => thread.ts === ts) } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(event => trace.push(event.text), () => {
      trace.push('caught-up');
      void source?.stop();
    });
    expect(trace).toEqual(['Thread 1', 'Thread 2', 'Thread 3', 'Thread 4', 'caught-up']);
  });

  it('hands the threads of a channel read after the history read over as history, past the queue limit, while the other channel runs live', async () => {
    const base = Math.floor(Date.now() / 1000) - 3600;
    // Channel B fails three polls, so the history read ends without it; its 25 threads come on the fourth poll.
    const threads = Array.from({ length: 25 }, (_, i) => ({ ts: `${base + i}.000100`, thread_ts: `${base + i}.000100`, reply_count: 1, user: 'U2', text: `Late thread ${i}` }));
    let aPolls = 0;
    let bPolls = 0;
    const { fetch } = slackApi({
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel') ?? '', url.searchParams.get('channel') === 'C1' ? 'general' : 'random') }),
      'conversations.history': (url) => {
        if (url.searchParams.get('channel') === 'C1') {
          aPolls += 1;
          // Channel A gets a new message on its fourth poll, after the history read has ended: a live message.
          const messages = aPolls === 4 ? [{ ts: String(Date.now() / 1000), user: 'U1', text: 'Live in A' }] : [];
          return { body: { ok: true, has_more: false, messages } };
        }
        bPolls += 1;
        if (bPolls <= 3) return { body: { ok: false, error: 'internal_error' } };
        return { body: { ok: true, has_more: false, messages: [...threads].reverse() } };
      },
      'conversations.replies': (url) => ({ body: { ok: true, messages: threads.filter(thread => thread.ts === url.searchParams.get('ts')) } }),
    });
    const handled: ChatWindow[] = [];
    const observer = new ChatObserver({
      sourceId: 'slack', windows: DEFAULT_WINDOW_OPTIONS, includeDirect: false, onlyChats: [], handle: async window => { handled.push(window); }, log: () => undefined,
    });
    const source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'random' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    // The events reach the observer with the history flag only for the channel that comes back after the history read.
    const flags = new Set<string>();
    const accept = observer.accept.bind(observer);
    observer.accept = (event, now, run) => {
      flags.add(`${event.chatId}:${event.history === true}`);
      accept(event, now, run);
    };
    const run = runSource(source, observer, { replay: true, tickMs: 5 });
    try {
      // The late threads are handed over while the run continues: the queue limit of 20 live windows does not apply.
      await until(() => handled.filter(window => window.chatId === 'C2').length === 25, 3000);
      expect(handled.filter(window => window.chatId === 'C2').flatMap(window => window.lines.map(line => line.text)).sort())
        .toEqual(threads.map(thread => thread.text).sort());
    } finally {
      await source.stop();
      await run;
    }
    // Channel A's message is live: its window is handed over by the stop, not by the history read.
    expect(handled.filter(window => window.chatId === 'C1').flatMap(window => window.lines.map(line => line.text))).toEqual(['Live in A']);
    expect(flags).toEqual(new Set(['C1:false', 'C2:true']));
  });

  it('calls onCaughtUp once a channel that keeps failing has failed three polls in a row, so a quiet channel is handed over before the stop', async () => {
    const handled: ChatWindow[] = [];
    let staleReads = 0;
    let handledBeforeStop = -1;
    let source: SlackSource | undefined;
    const { fetch } = slackApi({
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel') ?? '', url.searchParams.get('channel') === 'C1' ? 'general' : 'random') }),
      'conversations.history': (url) => {
        if (url.searchParams.get('channel') === 'C1') return { body: { ok: true, messages: [{ ts: '1734516000.000100', user: 'U1', text: 'Quiet message' }] } };
        staleReads += 1;
        // The stop comes only after the quiet window of the healthy channel had its chance to be handed over.
        if (staleReads === 10) {
          handledBeforeStop = handled.length;
          void source?.stop();
        }
        return { body: { ok: false, error: 'internal_error' } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'random' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    const observer = new ChatObserver({
      sourceId: 'slack', windows: DEFAULT_WINDOW_OPTIONS, includeDirect: false, onlyChats: [], handle: async window => { handled.push(window); }, log: () => undefined,
    });
    await runSource(source, observer, { replay: true });
    expect(handledBeforeStop).toBe(1);
    expect(handled.map(window => window.chatId)).toEqual(['C1']);
    expect(handled[0].lines.map(line => line.text)).toEqual(['Quiet message']);
  });

  it('holds onCaughtUp back for a channel that failed one poll, until that channel is read', async () => {
    const trace: string[] = [];
    let source: SlackSource | undefined;
    let flaky = 0;
    const { fetch } = slackApi({
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel') ?? '', url.searchParams.get('channel') === 'C1' ? 'general' : 'random') }),
      'conversations.history': (url) => {
        if (url.searchParams.get('channel') === 'C1') return { body: { ok: true, messages: [] } };
        flaky += 1;
        if (flaky === 1) return { body: { ok: false, error: 'internal_error' } };
        if (flaky === 2) return { body: { ok: true, messages: [{ ts: '1734516100.000100', user: 'U2', text: 'Read on the second poll' }] } };
        void source?.stop();
        return { body: { ok: true, messages: [] } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'random' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(event => trace.push(event.text), () => trace.push('caught-up'));
    expect(trace).toEqual(['Read on the second poll', 'caught-up']);
  });

  it('does not call onCaughtUp when the source is stopped while it reads the last channel', async () => {
    const trace: string[] = [];
    let source: SlackSource | undefined;
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        void source?.stop();
        return { body: { ok: true, messages: [] } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(() => undefined, () => trace.push('caught-up'));
    expect(trace).toEqual([]);
  });

  it('stops a channel the app is not in for the run, so it does not hold back the live run', async () => {
    const trace: string[] = [];
    let source: SlackSource | undefined;
    let general = 0;
    let c1Reads = 0;
    const { fetch } = slackApi({
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel') ?? '', url.searchParams.get('channel') === 'C1' ? 'general' : 'random') }),
      'conversations.history': (url) => {
        if (url.searchParams.get('channel') === 'C1') {
          c1Reads += 1;
          return { body: { ok: false, error: 'not_in_channel' } };
        }
        general += 1;
        if (general === 2) void source?.stop();
        return { body: { ok: true, messages: [] } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }, { id: 'C2', name: 'random' }], windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(() => undefined, () => trace.push('caught-up'));
    expect(trace).toEqual(['caught-up']);
    expect(general).toBe(2);
    expect(c1Reads).toBe(1);
  });

  it('waits for the time Slack asks for before it asks again', async () => {
    const times: number[] = [];
    let source: SlackSource | undefined;
    const { fetch } = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        times.push(Date.now());
        if (times.length === 1) return { status: 429, body: {}, retryAfter: '1' };
        void source?.stop();
        return { body: { ok: true, messages: [] } };
      },
    });
    source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 0, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch, log: () => undefined,
    });
    await source.start(() => undefined);
    expect(times).toHaveLength(2);
    expect(times[1] - times[0]).toBeGreaterThanOrEqual(950);
  });
});

describe('Slack progress is stored only when the observer stored its window', () => {
  const ADDED_AT = '2026-12-01T00:00:00.000Z';
  const channels = [{ id: 'C1', name: 'general' }];
  const history = [
    { ts: '1734516100.000100', user: 'U1', text: 'Stored one' },
    { ts: '1734516200.000100', user: 'U2', text: 'Stored two' },
  ];
  const windowOf = (events: ChatEvent[]): ChatWindow => ({
    key: JSON.stringify(['C1', null]),
    chatId: 'C1',
    chatName: 'general',
    direct: false,
    conversation: 1,
    openedAt: 0,
    lines: events.map(event => ({ id: event.id, ts: event.ts, author: event.author, kind: 'message' as const, text: event.text })),
  });

  it('delivers each message once per run while its window is open, and saves nothing before the window is stored', async () => {
    let polls = 0;
    let source: SlackSource | undefined;
    const api = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        polls += 1;
        if (polls === 2) void source?.stop();
        return { body: { ok: true, messages: history } };
      },
    });
    const saved: SlackProgress[] = [];
    source = new SlackSource({
      token: BOT_TOKEN, channels, windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: progress => saved.push(progress), fetch: api.fetch, log: () => undefined,
    });
    const delivered: ChatEvent[] = [];
    await source.start(event => {
      delivered.push(event);
    });
    expect(delivered.map(event => event.text)).toEqual(['Stored one', 'Stored two']);
    expect(polls).toBe(2);
    expect(saved).toEqual([]);
  });

  it('a stored window is not read again after a restart', async () => {
    const file = join(dir, 'slack-progress.json');
    const api = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': { body: { ok: true, messages: history } },
    });
    const first = new SlackSource({
      token: BOT_TOKEN, channels, windowStart: 1_734_510_000_000, pollMs: 1, progress: {},
      saveProgress: progress => writeSlackProgress(file, 'Eng', ADDED_AT, progress), fetch: api.fetch, log: () => undefined,
    });
    const delivered: ChatEvent[] = [];
    await first.start(event => {
      delivered.push(event);
      if (delivered.length === 2) void first.stop();
    });
    first.markStored(windowOf(delivered));
    expect(readSlackProgress(file, 'Eng', ADDED_AT)).toEqual({ C1: { top: 1734516200000, threads: {} } });

    // The restarted source reads the same history again and delivers nothing.
    let restartPolls = 0;
    let restarted: SlackSource | undefined;
    const restartedApi = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general') },
      'conversations.history': () => {
        restartPolls += 1;
        if (restartPolls === 2) void restarted?.stop();
        return { body: { ok: true, messages: history } };
      },
    });
    restarted = new SlackSource({
      token: BOT_TOKEN, channels, windowStart: 1_734_510_000_000, pollMs: 1, progress: readSlackProgress(file, 'Eng', ADDED_AT),
      saveProgress: () => undefined, fetch: restartedApi.fetch, log: () => undefined,
    });
    const restartedEvents: ChatEvent[] = [];
    await restarted.start(event => {
      restartedEvents.push(event);
    });
    expect(restartedEvents).toEqual([]);
    expect(restartPolls).toBe(2);
  });

  it.each([
    ['is_private', 'channel_private'],
    ['is_ext_shared', 'channel_external'],
    ['is_archived', 'archived'],
  ])('stops a channel that became %s while the source runs, and reads nothing from it', async (flag, reason) => {
    const api = slackApi({
      'conversations.info': { body: publicChannel('C1', 'general', { [flag]: true }) },
      'conversations.history': { body: { ok: true, messages: history } },
    });
    const logs: string[] = [];
    const events: ChatEvent[] = [];
    const source = new SlackSource({
      token: BOT_TOKEN, channels, windowStart: 1_734_510_000_000, pollMs: 1, progress: {}, saveProgress: () => undefined, fetch: api.fetch, log: message => logs.push(message),
    });
    await source.start(event => {
      events.push(event);
    });
    expect(events).toEqual([]);
    expect(api.calls.some(call => call.startsWith('conversations.history'))).toBe(false);
    expect(logs.join('\n')).toContain(reason);
  });
});

describe('omc observe slack add', () => {
  const token = BOT_TOKEN;
  const fixedNow = () => Date.parse('2026-12-18T10:00:00Z');

  function apiForAdd() {
    return slackApi({
      'auth.test': { body: authOk, scopes: READ_SCOPES },
      'conversations.info': (url) => ({ body: publicChannel(url.searchParams.get('channel')!, 'general') }),
    });
  }

  it('prints the notice and writes nothing without --members-notified', async () => {
    const sourcesFile = join(dir, 'slack.json');
    const out: string[] = [];
    const errors: string[] = [];
    const { fetch } = apiForAdd();
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 30, dryRun: false, membersNotified: false,
      token, sourcesFile, fetch, now: fixedNow, log: message => out.push(message), error: message => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('--members-notified');
    expect(out.join('\n')).toContain(slackNotice({ name: 'Engineering', backfillDays: 30 }));
    expect(existsSync(sourcesFile)).toBe(false);
  });

  it('saves the source with the SHA-256 of the notice and not the notice itself', async () => {
    const sourcesFile = join(dir, 'slack.json');
    const { fetch } = apiForAdd();
    const notice = slackNotice({ name: 'Engineering', backfillDays: 30 });
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 30, dryRun: false, membersNotified: true,
      token, sourcesFile, fetch, now: fixedNow, log: () => {}, error: () => {},
    });
    expect(code).toBe(0);
    const stored = readFileSync(sourcesFile, 'utf8');
    const digest = createHash('sha256').update(notice).digest('hex');
    expect(JSON.parse(stored).sources[0]).toMatchObject({ name: 'Engineering', backfillDays: 30, noticeSha256: digest, channels: [{ id: 'C1', name: 'general' }] });
    expect(stored).not.toContain('OMC now reads');
    expect(stored).not.toContain(token);
  });

  it('--dry-run prints the notice and the channels, and saves nothing', async () => {
    const sourcesFile = join(dir, 'slack.json');
    const out: string[] = [];
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 30, dryRun: true, membersNotified: true,
      token, sourcesFile, fetch: apiForAdd().fetch, now: fixedNow, log: message => out.push(message), error: () => {},
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain(slackNotice({ name: 'Engineering', backfillDays: 30 }));
    expect(out.join('\n')).toContain('Channels: #general.');
    expect(existsSync(sourcesFile)).toBe(false);
  });

  it('saving a name that is already saved replaces that source and keeps the others', async () => {
    const sourcesFile = join(dir, 'slack.json');
    writeFileSync(sourcesFile, JSON.stringify({ sources: [
      { name: 'Other', channels: [{ id: 'C9', name: 'ops' }], backfillDays: 1, addedAt: '2026-12-01T00:00:00.000Z', noticeSha256: 'x', membersNotified: true },
      { name: 'Engineering', channels: [{ id: 'C0', name: 'old' }], backfillDays: 30, addedAt: '2026-11-01T00:00:00.000Z', noticeSha256: 'y', membersNotified: true },
    ] }));
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 30, dryRun: false, membersNotified: true,
      token, sourcesFile, fetch: apiForAdd().fetch, now: fixedNow, log: () => {}, error: () => {},
    });
    expect(code).toBe(0);
    const sources = (JSON.parse(readFileSync(sourcesFile, 'utf8')) as { sources: Array<{ name: string; channels: unknown[] }> }).sources;
    expect(sources.map(source => source.name).sort()).toEqual(['Engineering', 'Other']);
    expect(sources.find(source => source.name === 'Engineering')?.channels).toEqual([{ id: 'C1', name: 'general' }]);
  });

  it('refuses a backfill outside 0 to 365 days before it asks Slack', async () => {
    const { fetch, calls } = apiForAdd();
    const errors: string[] = [];
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 366, dryRun: true, membersNotified: false,
      token, sourcesFile: join(dir, 'slack.json'), fetch, now: fixedNow, log: () => {}, error: message => errors.push(message),
    });
    expect(code).toBe(1);
    expect(calls).toEqual([]);
  });

  it('refuses a token that is not a bot token and says why', async () => {
    const errors: string[] = [];
    const code = await runSlackAdd({
      name: 'Engineering', channelIds: ['C1'], backfillDays: 30, dryRun: true, membersNotified: false,
      token: 'xoxp-1-user', sourcesFile: join(dir, 'slack.json'), fetch: apiForAdd().fetch, now: fixedNow, log: () => {}, error: message => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('not_a_bot_token');
  });
});

describe('Slack delivery guards (06.6)', () => {
  it('an event whose delivery fails is read again on the next poll', async () => {
    const api = slackApi({
      'conversations.history': {
        body: { ok: true, messages: [
          { ts: '1767000003.000100', user: 'U1', text: 'three' },
          { ts: '1767000002.000100', user: 'U1', text: 'two' },
          { ts: '1767000001.000100', user: 'U1', text: 'one' },
        ] },
      },
    });
    const channel = { id: 'C1', name: 'general' };
    const progress: SlackProgress = {};
    const delivered: string[] = [];
    let failOnce = true;
    const deliver = (event: ChatEvent): void => {
      if (event.text === 'two' && failOnce) {
        failOnce = false;
        throw new Error('handler fault');
      }
      delivered.push(event.text);
    };

    await expect(collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: api.fetch, progress, deliver })).rejects.toThrow('handler fault');
    expect(delivered).toEqual(['one']);
    await collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: api.fetch, progress, deliver });
    expect(delivered).toEqual(['one', 'two', 'three']);
  });

  it('a file share with text is a message, and a channel join is not', async () => {
    const api = slackApi({
      'conversations.history': {
        body: { ok: true, messages: [
          { ts: '1767000002.000100', user: 'U1', text: 'the plan is attached', subtype: 'file_share' },
          { ts: '1767000001.000100', user: 'U2', text: 'has joined the channel', subtype: 'channel_join' },
        ] },
      },
    });
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 0, fetch: api.fetch, progress: {} });
    expect(events.map((event) => event.text)).toEqual(['the plan is attached']);
  });

  it('a question read before its first reply is delivered again in the thread, with its answer', async () => {
    const root = { ts: '1767000001.000100', user: 'U1', text: 'can we ship on friday?', reply_count: 0 };
    const first = slackApi({ 'conversations.history': { body: { ok: true, messages: [root] } } });
    const progress: SlackProgress = {};
    const channel = { id: 'C1', name: 'general' };
    await collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: first.fetch, progress, deliver: () => undefined });

    const rootThreaded = { ...root, reply_count: 1, thread_ts: root.ts };
    const reply = { ts: '1767000002.000100', thread_ts: root.ts, user: 'U2', text: 'yes, after the migration' };
    const later = slackApi({
      'conversations.history': { body: { ok: true, messages: [rootThreaded] } },
      'conversations.replies': { body: { ok: true, messages: [rootThreaded, reply] } },
    });
    const events = await collect({ token: BOT_TOKEN, channel, windowStart: 0, fetch: later.fetch, progress });
    expect(events.filter((event) => event.thread === root.ts).map((event) => event.text)).toEqual([
      'can we ship on friday?',
      'yes, after the migration',
    ]);
  });
});
