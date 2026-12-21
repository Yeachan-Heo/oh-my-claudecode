import { createHash } from 'node:crypto';
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectThreadEvents, checkSlackSource, SlackError, SlackSource, type SlackFetch, type SlackResponse } from '../sources/slack.js';
import { runSlackAdd, slackNotice } from '../sources/slack-add.js';
import { ChatObserver } from '../observer.js';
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
function slackApi(routes: Record<string, Route | ((url: URL) => Route)>): { fetch: SlackFetch; calls: string[] } {
  const calls: string[] = [];
  const fetch: SlackFetch = async (rawUrl): Promise<SlackResponse> => {
    const url = new URL(rawUrl);
    const method = url.pathname.replace('/api/', '');
    calls.push(`${method}${url.search}`);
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
  return { fetch, calls };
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
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart, fetch, seen: new Set() });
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
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, seen: new Set() });
    expect(events.map(event => event.text)).toEqual(['Oldest', 'Middle', 'Newest']);
    expect(calls.filter(call => call.startsWith('conversations.history'))).toHaveLength(2);
  });

  it('stops at the page cap and logs that older messages are not read', async () => {
    const { fetch, calls } = slackApi({
      'conversations.history': { body: { ok: true, messages: [], has_more: true, response_metadata: { next_cursor: 'more' } } },
    });
    const logs: string[] = [];
    await collect({
      token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 1_734_510_000_000, fetch, seen: new Set(), log: message => logs.push(message),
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
    const seen = new Set<string>();

    const limited = slackApi({
      'conversations.history': history,
      'conversations.replies': (url) => (url.searchParams.get('ts') === second.ts ? { status: 429, body: {}, retryAfter: '1' } : replies(url)),
    });
    const delivered: ChatEvent[] = [];
    await expect(collectThreadEvents({ token: BOT_TOKEN, channel, windowStart, fetch: limited.fetch, seen, deliver: event => delivered.push(event) }))
      .rejects.toBeInstanceOf(SlackError);
    expect(delivered.map(event => event.text)).toEqual(['First thread']);

    const healthy = slackApi({ 'conversations.history': history, 'conversations.replies': replies });
    const events = await collect({ token: BOT_TOKEN, channel, windowStart, fetch: healthy.fetch, seen });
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
    const seen = new Set<string>();
    const logs: string[] = [];
    const poll = () => collect({ token: BOT_TOKEN, channel, windowStart, fetch, seen, log: message => logs.push(message) });

    expect((await poll()).map(event => event.text)).toEqual(['First thread', 'Third thread']);
    expect(await poll()).toEqual([]);
    expect(logs.join('\n')).toContain('thread_not_found');
  });

  it('keeps polling after a network error, which is not a Slack error', async () => {
    let calls = 0;
    const fetch: SlackFetch = async (): Promise<SlackResponse> => {
      calls += 1;
      if (calls === 1) throw new TypeError('fetch failed');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ ok: true, messages: [{ ts: '1734516000.000100', user: 'U1', text: 'Still here' }] }),
      };
    };
    const logs: string[] = [];
    const events: ChatEvent[] = [];
    const source = new SlackSource({
      token: BOT_TOKEN, channels: [{ id: 'C1', name: 'general' }], windowStart: 1_734_510_000_000, pollMs: 1, fetch, log: message => logs.push(message),
    });
    await source.start(event => {
      events.push(event);
      void source.stop();
    });
    expect(events.map(event => event.text)).toEqual(['Still here']);
    expect(logs.some(message => message.includes('fetch failed'))).toBe(true);
  });

  it('waits for the time Slack asks for when it limits the requests', async () => {
    const { fetch } = slackApi({ 'conversations.history': { status: 429, body: {}, retryAfter: '7' } });
    const failure = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 0, fetch, seen: new Set() })
      .catch((error: unknown) => error);
    expect((failure as SlackError).reason).toBe('rate_limited');
    expect((failure as SlackError).detail).toEqual({ retry_after_s: 7 });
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
    expect(stored).not.toContain('This channel');
    expect(stored).not.toContain(token);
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
    const seen = new Set<string>();
    const delivered: string[] = [];
    let failOnce = true;
    const deliver = (event: ChatEvent): void => {
      if (event.text === 'two' && failOnce) {
        failOnce = false;
        throw new Error('handler fault');
      }
      delivered.push(event.text);
    };

    await expect(collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: api.fetch, seen, deliver })).rejects.toThrow('handler fault');
    expect(delivered).toEqual(['one']);
    await collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: api.fetch, seen, deliver });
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
    const events = await collect({ token: BOT_TOKEN, channel: { id: 'C1', name: 'general' }, windowStart: 0, fetch: api.fetch, seen: new Set() });
    expect(events.map((event) => event.text)).toEqual(['the plan is attached']);
  });

  it('a question read before its first reply is delivered again in the thread, with its answer', async () => {
    const root = { ts: '1767000001.000100', user: 'U1', text: 'can we ship on friday?', reply_count: 0 };
    const first = slackApi({ 'conversations.history': { body: { ok: true, messages: [root] } } });
    const seen = new Set<string>();
    const channel = { id: 'C1', name: 'general' };
    await collectThreadEvents({ token: BOT_TOKEN, channel, windowStart: 0, fetch: first.fetch, seen, deliver: () => undefined });

    const rootThreaded = { ...root, reply_count: 1, thread_ts: root.ts };
    const reply = { ts: '1767000002.000100', thread_ts: root.ts, user: 'U2', text: 'yes, after the migration' };
    const later = slackApi({
      'conversations.history': { body: { ok: true, messages: [rootThreaded] } },
      'conversations.replies': { body: { ok: true, messages: [rootThreaded, reply] } },
    });
    const events = await collect({ token: BOT_TOKEN, channel, windowStart: 0, fetch: later.fetch, seen });
    expect(events.filter((event) => event.thread === root.ts).map((event) => event.text)).toEqual([
      'can we ship on friday?',
      'yes, after the migration',
    ]);
  });
});
