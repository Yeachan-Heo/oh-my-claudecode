import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordChannelStreamRow } from '../../../scripts/lib/progress-draft.mjs';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { ChannelStream, createDaemonChannelStream, typingIntervalMs } from '../channel-stream.js';
import { ChannelApiError, defaultChannelHttp, discordDestination, slackDestination, telegramDestination, type HttpClient, type HttpRequest, type HttpResponse } from '../channel-transports.js';
import { chatQueueStatus, enqueueChat, type ChatEntry } from '../chat-outbox.js';
import { outboxRoot } from '../outbox.js';
import { chunkBlock } from '../progress-draft.js';
import { SendNetworkError } from '../send-failure.js';

const SAVED: Record<string, string | undefined> = {};
/** Twenty seconds without a row end the typing action and the draft. */
const DRAFT_SILENCE_MS = 20 * 1000;
/** A progress file silent this long belongs to a dead session. */
const TYPING_SILENCE_MS = 10 * 60 * 1000;
const KEYS = ['OMC_CHANNEL_STREAM', 'OMC_HOME', 'OMC_STATE_DIR', 'TMUX_PANE', 'OMC_OFF_RECORD', 'OMC_JEV_LOG_DIR', 'OMC_NOTIFY_OUTBOX'];

let base: string;
let proj: string;
let calls: Array<{ method: string; path: string; body: Record<string, unknown> }>;
let nextId: number;

/** Telegram Bot API stand-in at the HTTP level: records each call and answers like the API does. */
const fakeHttp = async (request: HttpRequest): Promise<HttpResponse> => {
  const body = request.body ? JSON.parse(request.body) as Record<string, unknown> : {};
  const method = new URL(request.url).pathname.split('/').pop() ?? '';
  calls.push({ method, path: request.url, body });
  if (method === 'sendMessage') {
    nextId += 1;
    return { status: 200, body: JSON.stringify({ ok: true, result: { message_id: nextId } }) };
  }
  return { status: 200, body: JSON.stringify({ ok: true, result: true }) };
};

const count = (method: string) => calls.filter((call) => call.method === method).length;

beforeEach(() => {
  for (const key of KEYS) SAVED[key] = process.env[key];
  base = mkdtempSync(join(tmpdir(), 'channel-stream-'));
  proj = join(base, 'project');
  mkdirSync(proj);
  process.env.OMC_HOME = join(base, 'home');
  process.env.OMC_STATE_DIR = join(base, 'omc-state');
  process.env.TMUX_PANE = '%9';
  process.env.OMC_CHANNEL_STREAM = 'progress';
  calls = [];
  nextId = 100;
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of KEYS) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  rmSync(base, { recursive: true, force: true });
});

const pointerPath = (sid: string) => join(process.env.OMC_HOME as string, 'state', 'channel-stream', `${sid}.json`);

/** One stream over a Telegram destination, with the registration of drafts recorded. */
function makeStream(registered: unknown[] = []) {
  return new ChannelStream({
    flags: new Set(['progress']),
    destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    onDraftSent: (platform, messageId, sessionId, tmuxPaneId, projectPath) => {
      registered.push({ platform, messageId, sessionId, tmuxPaneId, projectPath });
    },
  });
}

/** The hook writes a row, then the daemon tick reads it at virtual time `at`. */
async function feed(stream: ChannelStream, event: string, sid: string, at: number, data: Record<string, unknown> = {}) {
  recordChannelStreamRow(event, { session_id: sid, cwd: proj, ...data }, proj);
  await stream.tick(at);
}

describe('channel stream progress draft over Telegram', () => {
  it('sends one draft after the first tool row, edits it on change, and deletes it at end', async () => {
    const registered: unknown[] = [];
    const stream = makeStream(registered);
    await feed(stream, 'UserPromptSubmit', 's1', 0, { transcript_path: '/t/s1.jsonl' });
    for (let i = 1; i <= 8; i += 1) {
      await feed(stream, 'PostToolUse', 's1', i * 500, { tool_name: 'Bash', tool_input: { command: `cmd ${i}` } });
    }
    expect(count('sendMessage')).toBe(1);
    const send = calls.find((call) => call.method === 'sendMessage');
    expect(send?.body).toMatchObject({ chat_id: '42', text: 'Bash cmd 1\nBash cmd 2\nBash cmd 3\nBash cmd 4' });
    expect(count('editMessageText')).toBe(1);
    expect(calls.find((call) => call.method === 'editMessageText')?.body).toMatchObject({ message_id: 101 });

    await feed(stream, 'Stop', 's1', 4500, { last_assistant_message: 'done' });
    expect(count('deleteMessage')).toBe(1);
    expect(calls.find((call) => call.method === 'deleteMessage')?.body).toEqual({ chat_id: '42', message_id: 101 });
    expect(existsSync(pointerPath('s1'))).toBe(false);
    expect(registered).toEqual([{ platform: 'telegram', messageId: '101', sessionId: 's1', tmuxPaneId: '%9', projectPath: proj }]);
  });

  it('keeps the draft when the turn ends with an error', async () => {
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 's2', 0);
    await feed(stream, 'PostToolUse', 's2', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's2', 1000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's2', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(count('sendMessage')).toBe(1);
    await feed(stream, 'StopFailure', 's2', 2500, { error: 'rate_limit' });
    expect(count('deleteMessage')).toBe(0);
    expect(existsSync(pointerPath('s2'))).toBe(false);
  });

  it('deletes the draft after twenty seconds without a row', async () => {
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 's4', 0);
    await feed(stream, 'PostToolUse', 's4', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's4', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await stream.tick(21000);
    expect(count('deleteMessage')).toBe(0);
    await stream.tick(22500);
    expect(count('deleteMessage')).toBe(1);
  });

  it('ignores a Telegram edit that reports the text as unchanged', async () => {
    const rejectingHttp = async (request: HttpRequest): Promise<HttpResponse> => {
      const method = new URL(request.url).pathname.split('/').pop() ?? '';
      if (method === 'editMessageText') {
        calls.push({ method, path: request.url, body: JSON.parse(request.body ?? '{}') as Record<string, unknown> });
        return { status: 400, body: JSON.stringify({ ok: false, description: 'Bad Request: message is not modified' }) };
      }
      return fakeHttp(request);
    };
    const stream = new ChannelStream({
      flags: new Set(['progress']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, rejectingHttp)],
    });
    await feed(stream, 'UserPromptSubmit', 's5', 0);
    await feed(stream, 'PostToolUse', 's5', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's5', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's5', 4000, { tool_name: 'Bash', tool_input: { command: 'pwd' } });
    await feed(stream, 'Stop', 's5', 4500, { last_assistant_message: 'done' });
    expect(count('editMessageText')).toBe(1);
    expect(count('deleteMessage')).toBe(1);
  });
});

/** A Telegram stand-in that refuses one method with the given status and description, and answers the rest. */
const refusing = (refused: string, status: number, description: string) => async (request: HttpRequest): Promise<HttpResponse> => {
  const method = new URL(request.url).pathname.split('/').pop() ?? '';
  if (method !== refused) return fakeHttp(request);
  calls.push({ method, path: request.url, body: JSON.parse(request.body ?? '{}') as Record<string, unknown> });
  return { status, body: JSON.stringify({ ok: false, description }) };
};

describe('channel stream failures, silence gaps and sessions over Telegram', () => {
  const streamOver = (http: (request: HttpRequest) => Promise<HttpResponse>) => new ChannelStream({
    flags: new Set(['progress']),
    destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, http)],
  });
  const ls = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });

  it('retries a draft that Telegram refuses, about once per retry interval, and tick never throws', async () => {
    const stream = streamOver(refusing('sendMessage', 429, 'Too Many Requests: retry after 30'));
    await feed(stream, 'UserPromptSubmit', 'f1', 0);
    await feed(stream, 'PostToolUse', 'f1', 500, ls('ls'));
    for (let at = 1000; at <= 20000; at += 500) await stream.tick(at);
    expect(count('sendMessage')).toBeGreaterThanOrEqual(1);
    expect(count('sendMessage')).toBeLessThanOrEqual(5);
  });

  it('keeps editing at most once per edit interval when Telegram no longer finds the draft', async () => {
    const stream = streamOver(refusing('editMessageText', 400, 'Bad Request: message to edit not found'));
    await feed(stream, 'UserPromptSubmit', 'f2', 0);
    await feed(stream, 'PostToolUse', 'f2', 500, ls('cmd 0'));
    for (let i = 1; i <= 36; i += 1) await feed(stream, 'PostToolUse', 'f2', 500 + i * 500, ls(`cmd ${i}`));
    expect(count('sendMessage')).toBe(1);
    expect(count('editMessageText')).toBeGreaterThanOrEqual(1);
    expect(count('editMessageText')).toBeLessThanOrEqual(10);
  });

  it('keeps the stream running when a network call throws', async () => {
    let attempts = 0;
    const offline = async (): Promise<HttpResponse> => {
      attempts += 1;
      throw new Error('getaddrinfo ENOTFOUND api.telegram.org');
    };
    const stream = streamOver(offline);
    await feed(stream, 'UserPromptSubmit', 'f3', 0);
    recordChannelStreamRow('PostToolUse', { session_id: 'f3', cwd: proj, ...ls('ls') }, proj);
    for (let at = 500; at <= 20000; at += 500) await stream.tick(at);
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(5);
  });

  it('removes the pointer at the end even when Telegram refuses to delete the draft', async () => {
    const stream = streamOver(refusing('deleteMessage', 500, 'Internal Server Error'));
    await feed(stream, 'UserPromptSubmit', 'f4', 0);
    await feed(stream, 'PostToolUse', 'f4', 500, ls('ls 1'));
    await feed(stream, 'PostToolUse', 'f4', 2000, ls('ls 2'));
    await feed(stream, 'Stop', 'f4', 2500, { last_assistant_message: 'done' });
    expect(count('deleteMessage')).toBe(1);
    expect(existsSync(pointerPath('f4'))).toBe(false);
  });

  it('edits each session draft in its own message when two sessions share one stream', async () => {
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 'two-a', 0);
    await feed(stream, 'UserPromptSubmit', 'two-b', 0);
    await feed(stream, 'PostToolUse', 'two-a', 500, ls('a 1'));
    await feed(stream, 'PostToolUse', 'two-b', 500, ls('b 1'));
    await stream.tick(2000);
    expect(count('sendMessage')).toBe(2);
    await feed(stream, 'PostToolUse', 'two-b', 2500, ls('b 2'));
    await feed(stream, 'PostToolUse', 'two-a', 4500, ls('a 2'));
    const edits = calls.filter((call) => call.method === 'editMessageText');
    expect(edits.find((call) => String(call.body.text).includes('a 2'))?.body).toMatchObject({ message_id: 101 });
    expect(edits.find((call) => String(call.body.text).includes('b 2'))?.body).toMatchObject({ message_id: 102 });
    await feed(stream, 'Stop', 'two-a', 5000, { last_assistant_message: 'done' });
    expect(calls.filter((call) => call.method === 'deleteMessage').map((call) => call.body.message_id)).toEqual([101]);
  });

  it('a new stream picks up a turn an earlier stream left, and removes its pointer at the end', async () => {
    const first = makeStream();
    await feed(first, 'UserPromptSubmit', 'restart', 0);
    await feed(first, 'PostToolUse', 'restart', 500, ls('ls 1'));
    const second = makeStream();
    await feed(second, 'PostToolUse', 'restart', 3000, ls('ls 2'));
    expect(existsSync(pointerPath('restart'))).toBe(true);
    await feed(second, 'Stop', 'restart', 4000, { last_assistant_message: 'done' });
    expect(existsSync(pointerPath('restart'))).toBe(false);
  });

  it('sends a new draft when a tool row comes after the silence delete, in the same turn', async () => {
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 'gap', 0);
    await feed(stream, 'PostToolUse', 'gap', 500, ls('build'));
    await feed(stream, 'PostToolUse', 'gap', 2000, ls('test'));
    expect(count('sendMessage')).toBe(1);
    await stream.tick(22500);
    expect(count('deleteMessage')).toBe(1);
    await feed(stream, 'PostToolUse', 'gap', 30000, ls('lint'));
    expect(count('sendMessage')).toBe(2);
    expect(String(calls.filter((call) => call.method === 'sendMessage').at(-1)?.body.text)).toContain('Bash lint');
    await feed(stream, 'Stop', 'gap', 31000, { last_assistant_message: 'done' });
    expect(count('deleteMessage')).toBe(2);
  });
});

describe('channel stream switch', () => {
  it('is not created without the progress, blocks or typing flag', () => {
    expect(createDaemonChannelStream({ telegramBotToken: '123:TOKEN', telegramChatId: '42' }, {})).toBeNull();
  });

  it('is not created without a configured chat', () => {
    expect(createDaemonChannelStream({}, { OMC_CHANNEL_STREAM: 'progress' })).toBeNull();
  });

  it('is created for a configured Telegram chat with the flag set', () => {
    expect(createDaemonChannelStream({ telegramBotToken: '123:TOKEN', telegramChatId: '42' }, { OMC_CHANNEL_STREAM: 'progress' })).not.toBeNull();
  });

  it('writes no rows and sends nothing while the switch is off', async () => {
    delete process.env.OMC_CHANNEL_STREAM;
    const stream = makeStream();
    expect(recordChannelStreamRow('UserPromptSubmit', { session_id: 's6', cwd: proj }, proj)).toBe(false);
    await stream.tick(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('s6'))).toBe(false);
  });
});

describe('channel stream typing indicator over Telegram', () => {
  const typingCalls = () => calls.filter((call) => call.method === 'sendChatAction');

  /** A stream with the typing flag only, so no draft is sent and only the typing action is counted. */
  const typingStream = (http: (request: HttpRequest) => Promise<HttpResponse> = fakeHttp) => new ChannelStream({
    flags: new Set(['typing']),
    destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, http)],
  });

  it('reads the typing interval in seconds and falls back to four seconds', () => {
    expect(typingIntervalMs({ OMC_CHANNEL_TYPING_INTERVAL_S: '2' })).toBe(2000);
    expect(typingIntervalMs({})).toBe(4000);
    expect(typingIntervalMs({ OMC_CHANNEL_TYPING_INTERVAL_S: '0' })).toBe(4000);
    expect(typingIntervalMs({ OMC_CHANNEL_TYPING_INTERVAL_S: 'soon' })).toBe(4000);
  });

  it('sends the action at start and every four seconds, and nothing after end', async () => {
    const stream = typingStream();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't1', cwd: proj }, proj);
    await stream.tick(0);
    expect(typingCalls()).toHaveLength(1);
    for (let at = 500; at < 9000; at += 500) await stream.tick(at);
    expect(typingCalls()).toHaveLength(3);
    await feed(stream, 'Stop', 't1', 9000, { last_assistant_message: 'done' });
    await stream.tick(13000);
    expect(typingCalls()).toHaveLength(3);
    expect(typingCalls()[0]?.body).toEqual({ chat_id: '42', action: 'typing' });
  });

  it('stops after five failures in a row', async () => {
    const failing = async (request: HttpRequest): Promise<HttpResponse> => {
      const method = new URL(request.url).pathname.split('/').pop() ?? '';
      if (method !== 'sendChatAction') return fakeHttp(request);
      calls.push({ method, path: request.url, body: {} });
      return { status: 400, body: JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }) };
    };
    const stream = typingStream(failing);
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't2', cwd: proj }, proj);
    // A tool row every half second keeps the turn from its silence stop, so only the failure limit can end the action.
    for (let at = 0; at <= 30000; at += 500) {
      recordChannelStreamRow('PostToolUse', { session_id: 't2', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } }, proj);
      await stream.tick(at);
    }
    expect(typingCalls()).toHaveLength(5);
  });

  it('stops the action after the silence limit without a row, and the turn still ends normally', async () => {
    const stream = typingStream();
    const t0 = Date.now();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't5', cwd: proj }, proj);
    await stream.tick(t0);
    for (let at = t0 + 4000; at < t0 + DRAFT_SILENCE_MS; at += 4000) await stream.tick(at);
    const before = typingCalls().length;
    expect(before).toBe(5);
    for (let at = t0 + DRAFT_SILENCE_MS + 4000; at <= t0 + DRAFT_SILENCE_MS + 20000; at += 4000) await stream.tick(at);
    expect(typingCalls()).toHaveLength(before);
    recordChannelStreamRow('Stop', { session_id: 't5', cwd: proj, last_assistant_message: 'done' }, proj);
    await stream.tick(t0 + DRAFT_SILENCE_MS + 24000);
    expect(typingCalls()).toHaveLength(before);
    expect(existsSync(pointerPath('t5'))).toBe(false);
  });

  it('brings the action back when a tool row arrives after the silence stop', async () => {
    const stream = typingStream();
    const t0 = Date.now();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't7', cwd: proj }, proj);
    await stream.tick(t0);
    for (let at = t0 + 4000; at <= t0 + DRAFT_SILENCE_MS + 4000; at += 4000) await stream.tick(at);
    const stopped = typingCalls().length;
    recordChannelStreamRow('PostToolUse', { session_id: 't7', cwd: proj, tool_name: 'Bash', tool_input: { command: 'make' } }, proj);
    await stream.tick(t0 + DRAFT_SILENCE_MS + 8000);
    expect(typingCalls().length).toBeGreaterThan(stopped);
  });

  it('does not start the action for a turn whose progress file has been silent for ten minutes', async () => {
    const stream = typingStream();
    const t0 = Date.now();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't6', cwd: proj }, proj);
    const progressPath = JSON.parse(readFileSync(pointerPath('t6'), 'utf8')).progressPath as string;
    const old = (t0 - TYPING_SILENCE_MS - 1000) / 1000;
    utimesSync(progressPath, old, old);
    await stream.tick(t0);
    await stream.tick(t0 + 4000);
    expect(typingCalls()).toHaveLength(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('t6'))).toBe(false);
  });

  it('stops at an error row', async () => {
    const stream = typingStream();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't3', cwd: proj }, proj);
    await stream.tick(0);
    recordChannelStreamRow('StopFailure', { session_id: 't3', cwd: proj }, proj);
    for (let at = 500; at <= 9000; at += 500) await stream.tick(at);
    expect(typingCalls()).toHaveLength(1);

    recordChannelStreamRow('UserPromptSubmit', { session_id: 't4', cwd: proj }, proj);
    await stream.tick(10000);
    recordChannelStreamRow('StopFailure', { session_id: 't4', cwd: proj, error: 'rate_limit' }, proj);
    for (let at = 10500; at <= 20000; at += 500) await stream.tick(at);
    expect(typingCalls()).toHaveLength(2);
  });
});

describe('channel stream over Discord and Slack', () => {
  interface Sent {
    verb: string;
    path: string;
    body: Record<string, unknown>;
    headers: Record<string, string>;
  }
  let sent: Sent[];

  /** Discord and Slack stand-in at the HTTP level: records each call and answers like the APIs do. */
  const platformHttp = async (request: HttpRequest): Promise<HttpResponse> => {
    const url = new URL(request.url);
    sent.push({
      verb: `${request.method} ${url.pathname}`,
      path: url.pathname,
      body: request.body ? JSON.parse(request.body) as Record<string, unknown> : {},
      headers: request.headers,
    });
    if (url.hostname === 'discord.com') {
      if (request.method === 'POST' && url.pathname.endsWith('/typing')) return { status: 204, body: '' };
      if (request.method === 'POST') return { status: 200, body: JSON.stringify({ id: '555' }) };
      if (request.method === 'PATCH') return { status: 200, body: JSON.stringify({ id: '555' }) };
      return { status: 204, body: '' };
    }
    if (url.pathname.endsWith('chat.postMessage')) return { status: 200, body: JSON.stringify({ ok: true, ts: '1700.1' }) };
    return { status: 200, body: JSON.stringify({ ok: true }) };
  };

  beforeEach(() => {
    sent = [];
  });

  it('sends the Discord draft with the bot header and no mentions, edits it and deletes it at end', async () => {
    const stream = new ChannelStream({
      flags: new Set(['progress']),
      destinations: [discordDestination({ botToken: 'DISCORD_TOKEN', channelId: '42' }, platformHttp)],
    });
    await feed(stream, 'UserPromptSubmit', 'd1', 0);
    for (let i = 1; i <= 8; i += 1) {
      await feed(stream, 'PostToolUse', 'd1', i * 500, { tool_name: 'Bash', tool_input: { command: `cmd ${i}` } });
    }
    await feed(stream, 'Stop', 'd1', 4500, { last_assistant_message: 'done' });

    const post = sent.find((call) => call.verb === 'POST /api/v10/channels/42/messages');
    expect(post?.headers.Authorization).toBe('Bot DISCORD_TOKEN');
    expect(post?.body).toMatchObject({ content: 'Bash cmd 1\nBash cmd 2\nBash cmd 3\nBash cmd 4', allowed_mentions: { parse: [] } });
    expect(sent.filter((call) => call.verb === 'PATCH /api/v10/channels/42/messages/555')).toHaveLength(1);
    expect(sent.filter((call) => call.verb === 'DELETE /api/v10/channels/42/messages/555')).toHaveLength(1);
  });

  it('sends the Slack draft with the bot token, escapes the text, and deletes it at end', async () => {
    const stream = new ChannelStream({
      flags: new Set(['progress']),
      destinations: [slackDestination({ botToken: 'xoxb-TOKEN', channelId: 'C1' }, platformHttp)],
    });
    await feed(stream, 'UserPromptSubmit', 's-slack', 0);
    await feed(stream, 'PostToolUse', 's-slack', 500, { tool_name: 'Bash', tool_input: { command: 'echo <!channel> & go' } });
    await feed(stream, 'PostToolUse', 's-slack', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'Stop', 's-slack', 2500, { last_assistant_message: 'done' });

    const post = sent.find((call) => call.verb === 'POST /api/chat.postMessage');
    expect(post?.headers.Authorization).toBe('Bearer xoxb-TOKEN');
    expect(post?.body).toEqual({ channel: 'C1', text: 'Bash echo &lt;!channel&gt; &amp; go\nBash ls' });
    expect(sent.find((call) => call.verb === 'POST /api/chat.delete')?.body).toEqual({ channel: 'C1', ts: '1700.1' });
  });

  it('sends the Discord typing action at start and every four seconds, and Slack none', async () => {
    const stream = new ChannelStream({
      flags: new Set(['typing']),
      destinations: [
        discordDestination({ botToken: 'DISCORD_TOKEN', channelId: '42' }, platformHttp),
        slackDestination({ botToken: 'xoxb-TOKEN', channelId: 'C1' }, platformHttp),
      ],
    });
    await feed(stream, 'UserPromptSubmit', 'd2', 0);
    for (let at = 500; at < 9000; at += 500) await stream.tick(at);
    await feed(stream, 'Stop', 'd2', 9000, { last_assistant_message: 'done' });
    const typing = sent.filter((call) => call.verb === 'POST /api/v10/channels/42/typing');
    expect(typing).toHaveLength(3);
    expect(sent.filter((call) => call.path.includes('chat.'))).toHaveLength(0);
  });

  it('is created for a configured Discord or Slack chat with the progress flag', () => {
    expect(createDaemonChannelStream({ discordBotToken: 'D', discordChannelId: '42' }, { OMC_CHANNEL_STREAM: 'progress' })).not.toBeNull();
    expect(createDaemonChannelStream({ slackBotToken: 'xoxb-T', slackChannelId: 'C1' }, { OMC_CHANNEL_STREAM: 'progress' })).not.toBeNull();
  });
});

describe('telegram destination target', () => {
  it('is the bot id and the chat id, never the token', () => {
    const http = vi.fn(fakeHttp);
    const destination = telegramDestination({ botToken: '123456:ABCdef', chatId: '999' }, http);
    expect(destination.target).toBe('123456:999');
    expect(destination.target).not.toContain('ABCdef');
    expect(http).not.toHaveBeenCalled();
  });

  it('is an empty bot id before the chat id when the token has no colon, so the token never becomes a target', () => {
    const http = vi.fn(fakeHttp);
    const destination = telegramDestination({ botToken: 'malformedtoken', chatId: '999' }, http);
    expect(destination.target).toBe(':999');
    expect(destination.target).not.toContain('malformedtoken');
    expect(http).not.toHaveBeenCalled();
  });
});

describe('chat text masking on the send path', () => {
  const sendMasked = async (text: string): Promise<string> => {
    await telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp).sendText(text, false);
    return String(calls.filter((call) => call.method === 'sendMessage').at(-1)?.body.text);
  };

  // Each secret is written in parts so that this file holds no whole credential.
  it.each([
    ['an Anthropic key', `key sk-ant-api03-${'Z'.repeat(20)}`, ['Z'.repeat(20)]],
    ['a generic sk- key', `token sk-${'Q'.repeat(24)} end`, ['Q'.repeat(24)]],
    ['a GitHub token', `push ghp_${'a'.repeat(36)} now`, ['a'.repeat(36)]],
    ['a JWT', 'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.dGhpc2lzYXNpZ25hdHVyZQ done', ['eyJzdWIi', 'dGhpc2lz']],
    ['a Bearer token of hex', 'use Bearer 9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c now', ['9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c']],
    ['a Bot token', 'connect with Bot 1234567890abcdefghijklmnop now', ['1234567890abcdefghijklmnop']],
    ['a secret-shaped assignment', 'API_KEY=abcd1234efgh5678', ['abcd1234efgh5678']],
    ['a password named in prose', 'the password: hunter2 is set', ['hunter2']],
  ])('masks %s before the chat gets it', async (_label, text, secrets) => {
    const sent = await sendMasked(text);
    for (const secret of secrets) expect(sent).not.toContain(secret);
  });

  it('leaves a plain sentence without an assignment word unchanged', async () => {
    expect(await sendMasked('Ran 3 checks, all green.')).toBe('Ran 3 checks, all green.');
  });

  // A draft is edited with the text of later rows: the edit is masked as the send is.
  it.each([
    ['Telegram', () => telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp), 'text'],
    ['Discord', () => discordDestination({ botToken: 'TOKEN', channelId: '42' }, fakeHttp), 'content'],
    ['Slack', () => slackDestination({ botToken: 'xoxb-TOKEN', channelId: 'C42' }, fakeHttp), 'text'],
  ])('masks the text of a %s draft edit', async (_label, destination, field) => {
    await destination().editText('7', `key sk-ant-api03-${'Z'.repeat(20)} here`);
    expect(String(calls.at(-1)?.body[field])).toBe('key sk-**** here');
  });

  // Known over-mask: redactTokens masks the value of every NAME that contains KEY, TOKEN, PASS and the like, so these
  // plain sentences lose a value. It.fails keeps the gap visible: drop .fails once redact.ts tells a secret-shaped value apart.
  it.fails('leaves "Tests passed: 42, failed: 0" unchanged', async () => {
    expect(await sendMasked('Tests passed: 42, failed: 0')).toBe('Tests passed: 42, failed: 0');
  });

  it.fails('leaves "const key = items[0];" unchanged', async () => {
    expect(await sendMasked('const key = items[0];')).toBe('const key = items[0];');
  });

  it.fails('leaves "tokens = countTokens(text)" unchanged', async () => {
    expect(await sendMasked('tokens = countTokens(text)')).toBe('tokens = countTokens(text)');
  });

  it.fails('leaves "function get(key: string): number" unchanged', async () => {
    expect(await sendMasked('function get(key: string): number')).toBe('function get(key: string): number');
  });
});

describe('channel stream text blocks and the acceptance run over Telegram', () => {
  const typingCalls = () => calls.filter((call) => call.method === 'sendChatAction');
  const sentMessages = () => calls.filter((call) => call.method === 'sendMessage').map((call) => String(call.body.text));
  const blockText = `${'a'.repeat(299)}.`;

  /** Writes assistant entries of a transcript, as Claude Code writes them: timed when written, after the turn started and before its end row. */
  const writeTranscript = (path: string, entries: Array<{ uuid: string; text: string }>) => {
    const at = new Date().toISOString();
    writeFileSync(path, entries.map((entry) => JSON.stringify({
      type: 'assistant',
      uuid: entry.uuid,
      timestamp: at,
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: entry.text }] },
    })).join('\n') + '\n');
  };

  /** One turn: a start, four tool calls within three seconds, a 300-character block, then the end event at 6 s. */
  async function playTurn(sid: string, endEvent: 'Stop' | 'StopFailure', endText?: string) {
    const transcript = join(base, `${sid}.jsonl`);
    const stream = new ChannelStream({
      flags: new Set(['progress', 'typing', 'blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    await feed(stream, 'UserPromptSubmit', sid, 0, { transcript_path: transcript });
    const tools = new Map([[500, 'ls 1'], [1000, 'ls 2'], [2000, 'ls 3'], [3000, 'ls 4']]);
    let typingBeforeEnd = 0;
    for (let at = 500; at <= 6000; at += 500) {
      if (at === 2500) writeTranscript(transcript, [{ uuid: `${sid}-a1`, text: blockText }]);
      const tool = tools.get(at);
      if (tool) recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command: tool } }, proj);
      if (at === 6000) {
        typingBeforeEnd = typingCalls().length;
        recordChannelStreamRow(endEvent, { session_id: sid, cwd: proj, last_assistant_message: endText ?? blockText, error: 'rate_limit' }, proj);
      }
      await stream.tick(at);
    }
    return { typingBeforeEnd, typingAfterEnd: typingCalls().length };
  }

  it('sends the draft, edits it, sends the 300-character block once at end, and deletes the draft', async () => {
    const { typingBeforeEnd, typingAfterEnd } = await playTurn('acc1', 'Stop');
    expect(typingBeforeEnd).toBeGreaterThanOrEqual(1);
    expect(typingAfterEnd).toBe(typingBeforeEnd);
    expect(count('editMessageText')).toBeGreaterThanOrEqual(1);
    expect(sentMessages().filter((text) => text === blockText)).toHaveLength(1);
    expect(sentMessages()).toHaveLength(2);
    expect(count('deleteMessage')).toBe(1);
  });

  it('masks a token in an assistant text block before the chat gets it', async () => {
    const transcript = join(base, 'mask1.jsonl');
    const secret = `sk-ant-api03-${'Z'.repeat(20)}`;
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    await feed(stream, 'UserPromptSubmit', 'mask1', 0, { transcript_path: transcript });
    writeTranscript(transcript, [{ uuid: 'mask1-a1', text: `key ${secret} here` }]);
    recordChannelStreamRow('Stop', { session_id: 'mask1', cwd: proj, last_assistant_message: `key ${secret} here` }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['key sk-**** here']);
    expect(sentMessages().join('\n')).not.toContain('Z'.repeat(20));
  });

  it('sends the last text of a turn whose end row and next start row are read in one pass', async () => {
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'k1', cwd: proj }, proj);
    await stream.tick(0);
    recordChannelStreamRow('Stop', { session_id: 'k1', cwd: proj, last_assistant_message: 'final old' }, proj);
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'k1', cwd: proj }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['final old']);
  });

  it('does not send the old turn text twice when its end row and the next start row are read together', async () => {
    const transcript = join(base, 'k2.jsonl');
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    const assistantLine = (uuid: string, timestamp: string, text: string) => `${JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp,
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`;
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'k2', cwd: proj, transcript_path: transcript }, proj);
    await stream.tick(0);
    recordChannelStreamRow('Stop', { session_id: 'k2', cwd: proj, last_assistant_message: 'old answer' }, proj);
    appendFileSync(transcript, assistantLine('k2-a1', new Date().toISOString(), 'old answer'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'k2', cwd: proj, transcript_path: transcript }, proj);
    appendFileSync(transcript, assistantLine('k2-a2', new Date(Date.now() + 60_000).toISOString(), 'new answer'));
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['old answer']);

    recordChannelStreamRow('Stop', { session_id: 'k2', cwd: proj, last_assistant_message: 'new answer' }, proj);
    await stream.tick(2000);
    expect(sentMessages()).toEqual(['old answer', 'new answer']);
  });

  it('writes no row and sends nothing for an off-record session, and deletes a draft already sent', async () => {
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = join(base, 'jev');
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 'off1', 0);
    await feed(stream, 'PostToolUse', 'off1', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 'off1', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(count('sendMessage')).toBe(1);
    expect(setOffRecord({ sessionId: 'off1', offRecord: true }, process.env)).toBe(true);
    await feed(stream, 'PostToolUse', 'off1', 3000, { tool_name: 'Bash', tool_input: { command: 'pwd' } });
    expect(count('deleteMessage')).toBe(1);
    await feed(stream, 'UserPromptSubmit', 'off2', 4000);
    setOffRecord({ sessionId: 'off2', offRecord: true }, process.env);
    await feed(stream, 'PostToolUse', 'off2', 4500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 'off2', 6000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(existsSync(pointerPath('off2'))).toBe(false);
    expect(count('sendMessage')).toBe(1);
  });

  it('keeps an off-record session silent when the daemon runs without the switch, and sends again after on-record', async () => {
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = join(base, 'jev');
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'dm1', cwd: proj }, proj);
    await stream.tick(0);
    expect(setOffRecord({ sessionId: 'dm1', offRecord: true }, process.env)).toBe(true);
    delete process.env.OMC_OFF_RECORD;
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'dm1', cwd: proj }, proj);
    recordChannelStreamRow('Stop', { session_id: 'dm1', cwd: proj, last_assistant_message: 'private answer' }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual([]);
    expect(existsSync(pointerPath('dm1'))).toBe(false);

    expect(setOffRecord({ sessionId: 'dm1', offRecord: false }, process.env)).toBe(true);
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'dm1', cwd: proj }, proj);
    await stream.tick(2000);
    recordChannelStreamRow('Stop', { session_id: 'dm1', cwd: proj, last_assistant_message: 'back on record' }, proj);
    await stream.tick(3000);
    expect(sentMessages()).toEqual(['back on record']);
  });

  it('writes no pointer for an off-record session whose hook runs without the switch, even before a tick', async () => {
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = join(base, 'jev');
    expect(setOffRecord({ sessionId: 'dm2', offRecord: true }, process.env)).toBe(true);
    delete process.env.OMC_OFF_RECORD;
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    expect(recordChannelStreamRow('UserPromptSubmit', { session_id: 'dm2', cwd: proj }, proj)).toBe(false);
    expect(recordChannelStreamRow('Stop', { session_id: 'dm2', cwd: proj, last_assistant_message: 'private answer' }, proj)).toBe(false);
    expect(existsSync(pointerPath('dm2'))).toBe(false);
    await stream.tick(1000);
    expect(sentMessages()).toEqual([]);
    expect(existsSync(pointerPath('dm2'))).toBe(false);
  });

  it('masks passwords and key headers in a tool command before the row is written', () => {
    const pw = `hunt${'er'}2x`;
    const key = `key-${'Q'.repeat(12)}`;
    const commands = [
      `curl --user admin:${pw} https://h`,
      `sshpass -p ${pw} ssh h`,
      `tool --password "${pw} tail" x`,
      `curl -H "X-API-Key: ${key}" https://h`,
    ];
    for (const command of commands) {
      recordChannelStreamRow('PostToolUse', { session_id: 'pw1', cwd: proj, tool_name: 'Bash', tool_input: { command } }, proj);
    }
    const progressPath = JSON.parse(readFileSync(pointerPath('pw1'), 'utf8')).progressPath as string;
    const args = readFileSync(progressPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line).arg as string);
    expect(args).toHaveLength(4);
    for (const arg of args) {
      expect(arg).not.toContain(pw);
      expect(arg).not.toContain('Q'.repeat(12));
    }
    expect(args[1]).toBe('sshpass -p **** ssh h');
  });

  it('keeps the draft on an error and sends the block the transcript holds', async () => {
    await playTurn('acc3', 'StopFailure');
    expect(count('deleteMessage')).toBe(0);
    expect(sentMessages().filter((text) => text === blockText)).toHaveLength(1);
  });

  const LIMIT_TEXT = "You've hit your session limit · resets 3:45pm";
  const LIMIT_SENTENCE = 'Turn stopped: session limit reached, resets 3:45pm.';

  /** A transcript with a text block and the API error entry a limit writes, both timed now, as Claude Code writes them. */
  const writeStoppedTranscript = (path: string, sid: string) => {
    const at = new Date().toISOString();
    const entry = (uuid: string, text: string, extra: Record<string, unknown> = {}) => JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: at,
      isSidechain: false,
      ...extra,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    });
    writeFileSync(path, `${entry(`${sid}-a1`, blockText)}\n${entry(`${sid}-a2`, LIMIT_TEXT, { isApiErrorMessage: true })}\n`);
  };

  it('sends the block and one sentence with the reason for a turn stopped on a limit, and no raw API error', async () => {
    const transcript = join(base, 'lim1.jsonl');
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'lim1', 0, { transcript_path: transcript });
    writeStoppedTranscript(transcript, 'lim1');
    recordChannelStreamRow('StopFailure', { session_id: 'lim1', cwd: proj, error: 'rate_limit', last_assistant_message: LIMIT_TEXT }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual([blockText, LIMIT_SENTENCE]);
  });

  it('sends no sentence for a deferred turn that stopped on a limit, and still sends its block', async () => {
    const transcript = join(base, 'lim2.jsonl');
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'lim2', 0, { transcript_path: transcript });
    writeStoppedTranscript(transcript, 'lim2');
    recordChannelStreamRow('StopFailure', { session_id: 'lim2', cwd: proj, error: 'rate_limit', last_assistant_message: LIMIT_TEXT }, proj, { ...process.env, OMC_ACCOUNTS_WORKER_ID: '3' });
    await stream.tick(1000);
    expect(sentMessages()).toEqual([blockText]);
  });

  it('says the reason is unknown for an error row written without a failure text', async () => {
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'lim3', 0);
    const progressPath = JSON.parse(readFileSync(pointerPath('lim3'), 'utf8')).progressPath as string;
    appendFileSync(progressPath, `${JSON.stringify({ ts: new Date().toISOString(), kind: 'error', error: 'server_error' })}\n`);
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['Turn stopped: an API error without a known reason.']);
  });

  it('does not send the sentence again when a restarted daemon reads the error row of an answered turn', async () => {
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'done1', 0);
    const pointer = readFileSync(pointerPath('done1'), 'utf8');
    recordChannelStreamRow('StopFailure', { session_id: 'done1', cwd: proj, error: 'rate_limit', last_assistant_message: LIMIT_TEXT }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual([LIMIT_SENTENCE]);

    // The pointer is put back, as if the daemon stopped before it removed it: a new daemon reads the same rows.
    writeFileSync(pointerPath('done1'), pointer);
    await blocksStream().tick(2000);
    expect(sentMessages()).toEqual([LIMIT_SENTENCE]);
  });

  it.each([undefined, '1'])('answers a turn whose start and error rows are written before the first tick, once, unless its error is deferred (OMC_NOTIFY_OUTBOX=%s)', async (outbox) => {
    if (outbox === undefined) delete process.env.OMC_NOTIFY_OUTBOX;
    else process.env.OMC_NOTIFY_OUTBOX = outbox;
    const stream = blocksStream();
    const limit = { error: 'rate_limit', last_assistant_message: LIMIT_TEXT };
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'pad1', cwd: proj }, proj);
    recordChannelStreamRow('StopFailure', { session_id: 'pad1', cwd: proj, ...limit }, proj);
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'pad2', cwd: proj }, proj);
    recordChannelStreamRow('StopFailure', { session_id: 'pad2', cwd: proj, ...limit }, proj, { ...process.env, OMC_ACCOUNTS_WORKER_ID: '3' });
    await stream.tick(0);
    expect(sentMessages()).toEqual([LIMIT_SENTENCE]);
    expect(existsSync(pointerPath('pad1'))).toBe(false);
    expect(existsSync(pointerPath('pad2'))).toBe(false);
  });

  /** A stream that sends text blocks over Telegram; `startedAt` is when it started (default: now). */
  const blocksStream = (startedAt?: number) => new ChannelStream({
    flags: new Set(['blocks']),
    destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    startedAt,
  });
  const blockTwo = `${'b'.repeat(299)}.`;
  const sentPath = (sid: string) => pointerPath(sid).replace(/\.json$/, '.sent');

  /** The time of a turn's end row, read from its progress file while its pointer still exists. */
  const endRowTs = (sid: string) => {
    const progressPath = JSON.parse(readFileSync(pointerPath(sid), 'utf8')).progressPath as string;
    const rows = readFileSync(progressPath, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as { kind: string; ts: string });
    return rows.find((row) => row.kind === 'end')?.ts;
  };

  /** Appends an assistant text entry to a transcript, timed when written, as Claude Code times it. */
  const appendAssistant = (path: string, uuid: string, text: string) => {
    const timestamp = new Date().toISOString();
    appendFileSync(path, `${JSON.stringify({ type: 'assistant', uuid, timestamp, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text }] } })}\n`);
  };

  /** A turn that has ended, written now as the hooks write it: a start, a tool call and the end row. */
  const endedTurn = (sid: string, text: string) => {
    recordChannelStreamRow('UserPromptSubmit', { session_id: sid, cwd: proj }, proj);
    recordChannelStreamRow('PostToolUse', { session_id: sid, cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } }, proj);
    recordChannelStreamRow('Stop', { session_id: sid, cwd: proj, last_assistant_message: text }, proj);
  };

  /** Moves a turn's pointer and rows to time `at`, as if the turn had been written then. */
  const ageTurn = (sid: string, at: Date) => {
    const ts = at.toISOString();
    const pointer = JSON.parse(readFileSync(pointerPath(sid), 'utf8')) as Record<string, unknown>;
    writeFileSync(pointerPath(sid), JSON.stringify({ ...pointer, turnStartedAt: ts, updatedAt: ts }));
    const progressPath = pointer.progressPath as string;
    const rows = readFileSync(progressPath, 'utf8').trimEnd().split('\n').map((line) => ({ ...(JSON.parse(line) as object), ts }));
    writeFileSync(progressPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  };

  it('answers a turn that ended before the daemon first saw it while its end row is under an hour old, and clears its pointer', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const stream = blocksStream();
    endedTurn('old1', 'done');
    await stream.tick(0);
    expect(sentMessages()).toEqual(['done']);
    expect(existsSync(pointerPath('old1'))).toBe(false);

    // Only the age of the end row counts, not the age of the progress file.
    endedTurn('old2', 'done');
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000);
    utimesSync(JSON.parse(readFileSync(pointerPath('old2'), 'utf8')).progressPath as string, thirtyMinutesAgo, thirtyMinutesAgo);
    await stream.tick(0);
    expect(sentMessages()).toEqual(['done', 'done']);
    expect(existsSync(pointerPath('old2'))).toBe(false);

    endedTurn('old3', 'done');
    ageTurn('old3', new Date(Date.now() - 2 * 60 * 60 * 1000));
    await stream.tick(0);
    expect(sentMessages()).toEqual(['done', 'done']);
    expect(existsSync(pointerPath('old3'))).toBe(false);
  });

  it('after a restart in the gap, sends the block sent before the restart once, and the held block and the reply once', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const transcript = join(base, 'gap.jsonl');
    const first = blocksStream();
    await feed(first, 'UserPromptSubmit', 'gap1', 0, { transcript_path: transcript });
    appendAssistant(transcript, 'gap-a', blockText);
    await first.tick(1000);
    appendAssistant(transcript, 'gap-b', blockTwo);
    await first.tick(2000);
    await first.tick(3000);
    expect(sentMessages()).toEqual([blockText]);

    // The daemon stops here: block B is held, and the turn ends while the daemon is down.
    recordChannelStreamRow('Stop', { session_id: 'gap1', cwd: proj, transcript_path: transcript, last_assistant_message: 'reply' }, proj);
    await blocksStream().tick(4000);
    expect(sentMessages()).toEqual([blockText, blockTwo, 'reply']);
    expect(existsSync(pointerPath('gap1'))).toBe(false);
  });

  it('after a restart in the middle of a turn, does not send again the block the first stream sent', async () => {
    const transcript = join(base, 'mid.jsonl');
    const first = blocksStream();
    await feed(first, 'UserPromptSubmit', 'mid1', 0, { transcript_path: transcript });
    appendAssistant(transcript, 'mid-a', blockText);
    await first.tick(1000);
    appendAssistant(transcript, 'mid-b', blockTwo);
    await first.tick(2000);
    await first.tick(3000);
    expect(sentMessages()).toEqual([blockText]);

    const second = blocksStream();
    await second.tick(3500);
    recordChannelStreamRow('Stop', { session_id: 'mid1', cwd: proj, last_assistant_message: 'reply' }, proj);
    await second.tick(4000);
    expect(sentMessages()).toEqual([blockText, blockTwo, 'reply']);
  });

  it('sends the blocks of a second turn of the same session, and records its start time in the .sent file', async () => {
    const transcript = join(base, 'second.jsonl');
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'two', 0, { transcript_path: transcript });
    const firstStart = JSON.parse(readFileSync(pointerPath('two'), 'utf8')).turnStartedAt as string;
    await feed(stream, 'Stop', 'two', 1000, { last_assistant_message: 'first' });
    expect(sentMessages()).toEqual(['first']);

    // A later millisecond, so the second turn's start time differs from the first's.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await feed(stream, 'UserPromptSubmit', 'two', 2000, { transcript_path: transcript });
    const secondStart = JSON.parse(readFileSync(pointerPath('two'), 'utf8')).turnStartedAt as string;
    expect(secondStart).not.toBe(firstStart);

    appendAssistant(transcript, 'two-a', blockText);
    await stream.tick(3000);
    appendAssistant(transcript, 'two-b', blockTwo);
    await stream.tick(4000);
    await stream.tick(5000);
    expect(sentMessages()).toEqual(['first', blockText]);
    expect(JSON.parse(readFileSync(sentPath('two'), 'utf8'))).toEqual({ turnStartedAt: secondStart, blockIds: ['two-a'] });

    await feed(stream, 'Stop', 'two', 6000, { last_assistant_message: 'second' });
    expect(sentMessages()).toEqual(['first', blockText, blockTwo, 'second']);
  });

  it('sends nothing for a turn whose .sent file records its end as answered', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    endedTurn('fin', 'done');
    const turnStartedAt = JSON.parse(readFileSync(pointerPath('fin'), 'utf8')).turnStartedAt as string;
    writeFileSync(sentPath('fin'), JSON.stringify({ turnStartedAt, blockIds: [], answeredEnd: endRowTs('fin') }));
    await blocksStream().tick(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('fin'))).toBe(false);
  });

  it('sends the text of each end row once when another hook blocked Stop and the turn went on', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'tail', 0);
    await feed(stream, 'Stop', 'tail', 1000, { last_assistant_message: 'done' });
    expect(sentMessages()).toEqual(['done']);
    expect(existsSync(pointerPath('tail'))).toBe(false);
    expect(JSON.parse(readFileSync(sentPath('tail'), 'utf8')).answeredEnd).toEqual(expect.any(String));

    // Another hook blocked Stop, so the turn goes on: its tool row writes a new pointer.
    await feed(stream, 'PostToolUse', 'tail', 1500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await stream.tick(2000);
    await stream.tick(2500);
    expect(sentMessages()).toEqual(['done']);
    expect(existsSync(pointerPath('tail'))).toBe(true);

    await feed(stream, 'Stop', 'tail', 3000, { last_assistant_message: 'fixed' });
    expect(sentMessages()).toEqual(['done', 'fixed']);
    expect(existsSync(pointerPath('tail'))).toBe(false);
  });

  it('after a restart between two end rows, sends the second end text once and not the first again', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const first = blocksStream();
    await feed(first, 'UserPromptSubmit', 'tail2', 0);
    await feed(first, 'Stop', 'tail2', 1000, { last_assistant_message: 'done' });
    await feed(first, 'PostToolUse', 'tail2', 1500, { tool_name: 'Bash', tool_input: { command: 'ls' } });

    const second = blocksStream();
    await second.tick(2000);
    expect(sentMessages()).toEqual(['done']);
    await feed(second, 'Stop', 'tail2', 3000, { last_assistant_message: 'fixed' });
    expect(sentMessages()).toEqual(['done', 'fixed']);
    expect(existsSync(pointerPath('tail2'))).toBe(false);
  });

  it('sends the text of each end row read in one pass, in order', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'pass', 0);
    recordChannelStreamRow('Stop', { session_id: 'pass', cwd: proj, last_assistant_message: 'done' }, proj);
    recordChannelStreamRow('PostToolUse', { session_id: 'pass', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } }, proj);
    recordChannelStreamRow('Stop', { session_id: 'pass', cwd: proj, last_assistant_message: 'fixed' }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['done', 'fixed']);
    expect(existsSync(pointerPath('pass'))).toBe(false);
  });

  it('sends a turn that goes on with no tool row between its end rows, with no chat queue switch', async () => {
    delete process.env.OMC_NOTIFY_OUTBOX;
    const transcript = join(base, 'cont.jsonl');
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'cont', 0, { transcript_path: transcript });
    await feed(stream, 'Stop', 'cont', 1000, { transcript_path: transcript, last_assistant_message: 'done' });
    expect(sentMessages()).toEqual(['done']);
    expect(existsSync(pointerPath('cont'))).toBe(false);

    // Another hook blocked Stop: the turn goes on with a text block and a second end row, and no tool row in between.
    appendAssistant(transcript, 'cont-a', blockText);
    await feed(stream, 'Stop', 'cont', 2000, { transcript_path: transcript, last_assistant_message: 'fixed' });
    expect(sentMessages()).toEqual(['done', blockText, 'fixed']);
    expect(existsSync(pointerPath('cont'))).toBe(false);
  });

  it('sends the text between two end rows read in one pass once, to the segment that owns it', async () => {
    const transcript = join(base, 'pass3.jsonl');
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'pass3', 0, { transcript_path: transcript });
    appendAssistant(transcript, 'pass3-a', 'done');
    recordChannelStreamRow('Stop', { session_id: 'pass3', cwd: proj, transcript_path: transcript, last_assistant_message: 'done' }, proj);
    // A later millisecond, so the block written after the first end row is later than it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    appendAssistant(transcript, 'pass3-b', 'mid block');
    recordChannelStreamRow('Stop', { session_id: 'pass3', cwd: proj, transcript_path: transcript, last_assistant_message: 'fixed' }, proj);
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'pass3', cwd: proj, transcript_path: transcript }, proj);
    await stream.tick(1000);
    expect(sentMessages()).toEqual(['done', 'mid block', 'fixed']);
    expect(existsSync(pointerPath('pass3'))).toBe(true);
  });

  it('keeps the pointer of a turn whose next end row is written while its text is sent, and answers that row on the next tick', async () => {
    // Another hook blocks Stop while the first text goes out: its end row is written during the send.
    const writesWhileSending = async (request: HttpRequest): Promise<HttpResponse> => {
      const response = await fakeHttp(request);
      if (calls[calls.length - 1]?.body.text === 'done') {
        recordChannelStreamRow('Stop', { session_id: 'race', cwd: proj, last_assistant_message: 'fixed' }, proj);
      }
      return response;
    };
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, writesWhileSending)],
    });
    await feed(stream, 'UserPromptSubmit', 'race', 0);
    await feed(stream, 'Stop', 'race', 1000, { last_assistant_message: 'done' });
    expect(sentMessages()).toEqual(['done']);
    expect(existsSync(pointerPath('race'))).toBe(true);

    await stream.tick(1500);
    expect(sentMessages()).toEqual(['done', 'fixed']);
    expect(existsSync(pointerPath('race'))).toBe(false);
  });

  it('waits for the full text of a cut end row that the transcript writes late, then sends it whole once', async () => {
    const transcript = join(base, 'cut1.jsonl');
    const longText = `${'long '.repeat(400)}end.`;
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'cut1', 0, { transcript_path: transcript });
    // Claude Code times the entry before the end row, but the entry reaches the transcript after the daemon's read.
    const at = new Date().toISOString();
    await feed(stream, 'Stop', 'cut1', 1000, { transcript_path: transcript, last_assistant_message: longText });
    expect(sentMessages()).toEqual([]);
    appendFileSync(transcript, `${JSON.stringify({ type: 'assistant', uuid: 'cut1-a', timestamp: at, isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: longText }] } })}\n`);
    await stream.tick(1500);
    expect(sentMessages()).toEqual([longText]);
    await stream.tick(2000);
    expect(sentMessages()).toEqual([longText]);
    expect(existsSync(pointerPath('cut1'))).toBe(false);
  });

  it('sends the row text of a cut end row once two seconds have passed, when the transcript never has the full text', async () => {
    const transcript = join(base, 'cut2.jsonl');
    const longText = `${'long '.repeat(400)}end.`;
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'cut2', 0, { transcript_path: transcript });
    await feed(stream, 'Stop', 'cut2', 1000, { transcript_path: transcript, last_assistant_message: longText });
    await stream.tick(2500);
    expect(sentMessages()).toEqual([]);
    await stream.tick(3000);
    expect(sentMessages()).toHaveLength(1);
    expect(longText.startsWith(sentMessages()[0])).toBe(true);
    expect(sentMessages()[0].length).toBeLessThan(longText.length);
    expect(existsSync(pointerPath('cut2'))).toBe(false);
  });

  it('records a turn answered in its .sent file when the end row has no text, and sends nothing', async () => {
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'notext', 0);
    await feed(stream, 'Stop', 'notext', 1000);
    expect(count('sendMessage')).toBe(0);
    expect(JSON.parse(readFileSync(sentPath('notext'), 'utf8'))).toEqual({ turnStartedAt: expect.any(String), blockIds: [], answeredEnd: expect.any(String) });
    expect(readdirSync(join(process.env.OMC_HOME as string, 'state', 'channel-stream')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('after a restart in a long tool, does not send again the blocks the first stream sent', async () => {
    const transcript = join(base, 'idle.jsonl');
    const first = blocksStream();
    await feed(first, 'UserPromptSubmit', 'idle1', 0, { transcript_path: transcript });
    appendAssistant(transcript, 'idle-a', blockText);
    await first.tick(1000);
    appendAssistant(transcript, 'idle-b', blockTwo);
    await first.tick(2000);
    await first.tick(3000);
    expect(sentMessages()).toEqual([blockText]);

    // The tool runs past the progress silence limit, and the daemon restarts meanwhile: the pointer goes, the .sent file stays.
    const progressPath = JSON.parse(readFileSync(pointerPath('idle1'), 'utf8')).progressPath as string;
    const silent = new Date(Date.now() - TYPING_SILENCE_MS - 60_000);
    utimesSync(progressPath, silent, silent);
    const second = blocksStream();
    await second.tick(3500);
    expect(existsSync(pointerPath('idle1'))).toBe(false);
    expect(existsSync(sentPath('idle1'))).toBe(true);

    // The tool ends; its row writes a pointer with the row's time, not the turn's start time.
    recordChannelStreamRow('PostToolUse', { session_id: 'idle1', cwd: proj, tool_name: 'Bash', tool_input: { command: 'make' } }, proj);
    await second.tick(4000);
    await second.tick(5000);
    expect(sentMessages()).toEqual([blockText]);

    await feed(second, 'Stop', 'idle1', 6000, { last_assistant_message: blockTwo });
    expect(sentMessages()).toEqual([blockText, blockTwo]);
  });

  it('answers a new turn after its start row, though the turn before it was answered', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const stream = blocksStream();
    await feed(stream, 'UserPromptSubmit', 'again', 0);
    await feed(stream, 'Stop', 'again', 1000, { last_assistant_message: 'first' });
    await feed(stream, 'PostToolUse', 'again', 1500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    // A later millisecond, so the second turn's start time differs from the first's.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await feed(stream, 'UserPromptSubmit', 'again', 2000);
    await feed(stream, 'Stop', 'again', 3000, { last_assistant_message: 'second' });
    expect(sentMessages()).toEqual(['first', 'second']);
    expect(existsSync(pointerPath('again'))).toBe(false);
  });

  it('keeps the .sent file of a turn with no pointer for a day, answered or not', async () => {
    const stream = blocksStream();
    const dir = join(process.env.OMC_HOME as string, 'state', 'channel-stream');
    mkdirSync(dir, { recursive: true });
    const answered = join(dir, 'answered.sent');
    const unfinishedHour = join(dir, 'unfinished-hour.sent');
    const unfinishedDay = join(dir, 'unfinished-day.sent');
    const fresh = join(dir, 'fresh.sent');
    const answeredDay = join(dir, 'answered-day.sent');
    const answeredRecord = JSON.stringify({ turnStartedAt: '2026-12-31T10:00:00.000Z', blockIds: [], answeredEnd: '2026-12-31T10:00:01.000Z' });
    const unfinishedRecord = JSON.stringify({ turnStartedAt: '2026-12-31T10:00:00.000Z', blockIds: [] });
    writeFileSync(answered, answeredRecord);
    writeFileSync(unfinishedHour, unfinishedRecord);
    writeFileSync(unfinishedDay, unfinishedRecord);
    writeFileSync(fresh, answeredRecord);
    writeFileSync(answeredDay, answeredRecord);
    const hourAgo = new Date(Date.now() - 60 * 60 * 1000 - 60_000);
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000 - 60_000);
    utimesSync(answered, hourAgo, hourAgo);
    utimesSync(unfinishedHour, hourAgo, hourAgo);
    utimesSync(answeredDay, dayAgo, dayAgo);
    utimesSync(unfinishedDay, dayAgo, dayAgo);
    await stream.tick(0);
    expect(existsSync(answeredDay)).toBe(false);
    expect(existsSync(answered)).toBe(true);
    expect(existsSync(unfinishedHour)).toBe(true);
    expect(existsSync(unfinishedDay)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('sends nothing for a turn whose error row is older than the stream, and clears its pointer', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'err0', cwd: proj }, proj);
    recordChannelStreamRow('StopFailure', { session_id: 'err0', cwd: proj, error: 'rate_limit' }, proj);
    await blocksStream(Date.now() + 60_000).tick(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('err0'))).toBe(false);
  });

  it('does not answer a turn that ended before the daemon first saw it while the chat queue switch is off', async () => {
    delete process.env.OMC_NOTIFY_OUTBOX;
    endedTurn('gate', 'done');
    await blocksStream().tick(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('gate'))).toBe(false);
  });

  it('writes nothing and sends nothing without the switch', async () => {
    delete process.env.OMC_CHANNEL_STREAM;
    const transcript = join(base, 'off.jsonl');
    writeTranscript(transcript, [{ uuid: 'off-a1', text: blockText }]);
    const stream = new ChannelStream({
      flags: new Set([]),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    await feed(stream, 'UserPromptSubmit', 'off', 0, { transcript_path: transcript });
    await feed(stream, 'Stop', 'off', 6000, { last_assistant_message: blockText });
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('off'))).toBe(false);
  });

  it('sends a fenced block longer than a Telegram message as two closed parts', async () => {
    const body = Array.from({ length: 52 }, (_, i) => `row ${String(i).padStart(2, '0')} ${'x'.repeat(90)}`).join('\n');
    const fenced = `\`\`\`\n${body}\n\`\`\``;
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    const transcript = join(base, 'fence.jsonl');
    await feed(stream, 'UserPromptSubmit', 'fence', 0, { transcript_path: transcript });
    // The end row keeps only the start of a long text; the full block comes from the transcript.
    writeTranscript(transcript, [{ uuid: 'fence-a1', text: fenced }]);
    await feed(stream, 'Stop', 'fence', 1000, { last_assistant_message: fenced });
    const parts = sentMessages();
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(part.split('\n').filter((line) => line.startsWith('```'))).toHaveLength(2);
    }
  });

  it('sends the draft silently and the text blocks with a notification', async () => {
    const draftStream = makeStream();
    await feed(draftStream, 'UserPromptSubmit', 'sil1', 0);
    await feed(draftStream, 'PostToolUse', 'sil1', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(draftStream, 'PostToolUse', 'sil1', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    expect(calls.find((call) => call.method === 'sendMessage')?.body.disable_notification).toBe(true);

    const blockStream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    await feed(blockStream, 'UserPromptSubmit', 'sil2', 0);
    await feed(blockStream, 'Stop', 'sil2', 1000, { last_assistant_message: 'final answer' });
    const block = calls.find((call) => call.method === 'sendMessage' && call.body.text === 'final answer');
    expect(block?.body.disable_notification).toBe(false);
  });

  it('reports the id of each text block with the pane of its turn, so a reply to it reaches the session', async () => {
    const sent: Array<[string, string, string, string | null, string]> = [];
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
      onBlockSent: (platform, messageId, sessionId, tmuxPaneId, projectPath) => {
        sent.push([platform, messageId, sessionId, tmuxPaneId, projectPath]);
      },
    });
    await feed(stream, 'UserPromptSubmit', 'blk', 0);
    await feed(stream, 'Stop', 'blk', 1000, { last_assistant_message: 'final answer' });
    expect(sent).toEqual([['telegram', '101', 'blk', '%9', proj]]);
  });

  it('sends each text block once when more are appended to the transcript during the turn', async () => {
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    const transcript = join(base, 'append.jsonl');
    const appendText = (uuid: string, text: string) => appendFileSync(transcript, `${JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: new Date(Date.now() + 60_000).toISOString(),
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text }] },
    })}\n`);
    await feed(stream, 'UserPromptSubmit', 'app', 0, { transcript_path: transcript });
    appendText('app-1', 'first block');
    await stream.tick(1000);
    appendText('app-2', 'second block');
    await stream.tick(2100);
    await feed(stream, 'Stop', 'app', 2600, { last_assistant_message: 'second block' });
    expect(sentMessages().filter((text) => text === 'first block')).toHaveLength(1);
    expect(sentMessages().filter((text) => text === 'second block')).toHaveLength(1);
  });

  it('logs how many characters of a text block were not sent when Telegram refuses it', async () => {
    const logs: string[] = [];
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, refusing('sendMessage', 429, 'Too Many Requests: retry after 30'))],
      log: (message) => logs.push(message),
    });
    await feed(stream, 'UserPromptSubmit', 'lg', 0);
    await feed(stream, 'Stop', 'lg', 1000, { last_assistant_message: 'final answer' });
    expect(logs.some((line) => /^channel block telegram: .+; 12 characters not sent$/.test(line))).toBe(true);
  });

  // Three Telegram parts: three paragraphs of about 3000 characters, which chunkBlock cuts at the paragraph breaks.
  const threeParts = ['one', 'two', 'three'].map((word) => `${word} ${'x'.repeat(3000)}`).join('\n\n');

  /** Telegram answers the first sendMessage, and each later one with `refuse`, which answers or throws. */
  const laterSendsRefused = (refuse: () => Promise<HttpResponse>) => {
    let sends = 0;
    return async (request: HttpRequest): Promise<HttpResponse> => {
      if (new URL(request.url).pathname.split('/').pop() !== 'sendMessage') return fakeHttp(request);
      sends += 1;
      if (sends === 1) return fakeHttp(request);
      calls.push({ method: 'sendMessage', path: request.url, body: JSON.parse(request.body ?? '{}') as Record<string, unknown> });
      return refuse();
    };
  };

  /** A turn whose final text is `text`, read from the transcript as a long text is, then its end row. */
  async function stopWithBlock(stream: ChannelStream, sid: string, text: string) {
    const transcript = join(base, `${sid}.jsonl`);
    await feed(stream, 'UserPromptSubmit', sid, 0, { transcript_path: transcript });
    writeTranscript(transcript, [{ uuid: `${sid}-a1`, text }]);
    await feed(stream, 'Stop', sid, 1000, { last_assistant_message: text });
  }

  it('queues the parts from the one the chat refused on, and sends no more of the block directly', async () => {
    const queued: string[][] = [];
    const tooMany = async (): Promise<HttpResponse> => ({ status: 429, body: JSON.stringify({ ok: false, description: 'Too Many Requests: retry after 30' }) });
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, laterSendsRefused(tooMany))],
      queueReply: (_destination, parts) => {
        queued.push(parts);
        return true;
      },
    });
    await stopWithBlock(stream, 'q429', threeParts);
    const chunks = chunkBlock(threeParts, 4096);
    expect(chunks).toHaveLength(3);
    expect(count('sendMessage')).toBe(2);
    expect(queued).toEqual([chunks.slice(1)]);
  });

  it('queues only the part after one the chat left unknown, and logs that it is not repeated', async () => {
    const queued: string[][] = [];
    const logs: string[] = [];
    const serverError = async (): Promise<HttpResponse> => ({ status: 500, body: JSON.stringify({ ok: false, description: 'Internal Server Error' }) });
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, laterSendsRefused(serverError))],
      queueReply: (_destination, parts) => {
        queued.push(parts);
        return true;
      },
      log: (message) => logs.push(message),
    });
    await stopWithBlock(stream, 'q500', threeParts);
    const chunks = chunkBlock(threeParts, 4096);
    expect(queued).toEqual([chunks.slice(2)]);
    expect(logs).toEqual(['channel block telegram: telegram sendMessage: Internal Server Error; 1 part not repeated, outcome unknown; 1 part queued for retry']);
  });

  it('queues only the part after a Discord request that timed out, since its outcome is unknown', async () => {
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      posts += 1;
      if (posts === 1) return { status: 200, headers: new Headers(), text: async () => JSON.stringify({ id: '555' }) };
      throw new DOMException('timed out', 'TimeoutError');
    }));
    const queued: Array<[string, string[]]> = [];
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [discordDestination({ botToken: 'B', channelId: '1' }, defaultChannelHttp)],
      queueReply: (destination, parts) => {
        queued.push([destination.platform, parts]);
        return true;
      },
    });
    await stopWithBlock(stream, 'qdc', threeParts);
    const chunks = chunkBlock(threeParts, 2000);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(posts).toBe(2);
    expect(queued).toEqual([['discord-bot', chunks.slice(2)]]);
  });

  it('sends no block directly while the chat queue holds a reply to the same chat, even one in flight', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    // An earlier reply whose request had no answer: it is in flight, and the queue will not send it again.
    expect(enqueueChat({
      purpose: 'reply',
      platform: 'telegram',
      target: '123:42',
      event: 'channel-block',
      ownerSessionId: 'older',
      sessionIds: ['older'],
      parts: ['older part'],
      failed: { delivered: 'unknown' },
    })).toBe(true);
    const queued: string[][] = [];
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
      queueReply: (_destination, parts) => {
        queued.push(parts);
        return true;
      },
    });
    await feed(stream, 'UserPromptSubmit', 'backlog', 0);
    await feed(stream, 'Stop', 'backlog', 1000, { last_assistant_message: 'final answer' });
    expect(count('sendMessage')).toBe(0);
    expect(queued).toEqual([['final answer']]);
  });

  it('keeps the log line of the characters not sent when the queue does not take the parts', async () => {
    const logs: string[] = [];
    const attempts: string[][] = [];
    const tooMany = async (): Promise<HttpResponse> => ({ status: 429, body: JSON.stringify({ ok: false, description: 'Too Many Requests: retry after 30' }) });
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, laterSendsRefused(tooMany))],
      queueReply: (_destination, parts) => {
        attempts.push(parts);
        return false;
      },
      log: (message) => logs.push(message),
    });
    await stopWithBlock(stream, 'qno', threeParts);
    const chunks = chunkBlock(threeParts, 4096);
    expect(attempts).toEqual([chunks.slice(1)]);
    expect(logs).toEqual([`channel block telegram: telegram sendMessage: Too Many Requests: retry after 30; ${chunks.slice(1).join('').length} characters not sent`]);
  });

  it('queues a refused block in the chat outbox only while the outbox switch is on', async () => {
    const discordRefusedSecond = () => {
      let posts = 0;
      vi.stubGlobal('fetch', vi.fn(async () => {
        posts += 1;
        if (posts === 1) return { status: 200, headers: new Headers(), text: async () => JSON.stringify({ id: '555' }) };
        return { status: 429, headers: new Headers(), text: async () => JSON.stringify({ retry_after: 30 }) };
      }));
    };

    discordRefusedSecond();
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const queuedStream = createDaemonChannelStream({ discordBotToken: 'B', discordChannelId: '1' }, { OMC_CHANNEL_STREAM: 'blocks', OMC_NOTIFY_OUTBOX: '1' });
    if (!queuedStream) throw new Error('the channel stream has no destination');
    await stopWithBlock(queuedStream, 'qon', threeParts);
    expect(chatQueueStatus().queued).toBe(1);

    vi.unstubAllGlobals();
    discordRefusedSecond();
    delete process.env.OMC_NOTIFY_OUTBOX;
    const directStream = createDaemonChannelStream({ discordBotToken: 'B', discordChannelId: '1' }, { OMC_CHANNEL_STREAM: 'blocks' });
    if (!directStream) throw new Error('the channel stream has no destination');
    await stopWithBlock(directStream, 'qoff', threeParts);
    // Still the entry of the first run: with the switch off the refused block is not queued.
    expect(chatQueueStatus().queued).toBe(1);
  });

  /** The entries of the chat queue, as stored on disk. */
  function queuedEntries(): ChatEntry[] {
    const dir = join(outboxRoot(), 'chat');
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')) as ChatEntry);
  }

  it('stores a block refused for a retry with the wait the chat gave, its pane and its session', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      posts += 1;
      if (posts === 1) return { status: 200, headers: new Headers(), text: async () => JSON.stringify({ id: '555' }) };
      return { status: 429, headers: new Headers(), text: async () => JSON.stringify({ retry_after: 30 }) };
    }));
    const stream = createDaemonChannelStream({ discordBotToken: 'B', discordChannelId: '1' }, { OMC_CHANNEL_STREAM: 'blocks', OMC_NOTIFY_OUTBOX: '1' });
    if (!stream) throw new Error('the channel stream has no destination');
    await stopWithBlock(stream, 'qc', threeParts);

    const destination = discordDestination({ botToken: 'B', channelId: '1' }, defaultChannelHttp);
    const entries = queuedEntries();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry).toMatchObject({
      purpose: 'reply',
      platform: destination.platform,
      target: destination.target,
      event: 'channel-block',
      ownerSessionId: 'qc',
      sessionIds: ['qc'],
      tmuxPaneId: '%9',
      mapping: { sessionId: 'qc', tmuxPaneId: '%9', tmuxSessionName: '', event: 'channel-block', projectPath: proj },
      attempts: 1,
    });
    expect(entry.parts).toHaveLength(chunkBlock(threeParts, destination.textLimit).length - 1);
    // The first try was refused with a wait of 30 s: the part is due after it, not at once.
    expect(Date.parse(entry.dueAt) - Date.parse(entry.queuedAt)).toBe(30_000);
    expect(entry.holdUntil).toBe(entry.dueAt);
  });

  it('stores a block left with an unknown outcome as due at once and not in flight', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      posts += 1;
      if (posts === 1) return { status: 200, headers: new Headers(), text: async () => JSON.stringify({ id: '555' }) };
      return { status: 500, headers: new Headers(), text: async () => JSON.stringify({ message: 'Internal Server Error' }) };
    }));
    const stream = createDaemonChannelStream({ discordBotToken: 'B', discordChannelId: '1' }, { OMC_CHANNEL_STREAM: 'blocks', OMC_NOTIFY_OUTBOX: '1' });
    if (!stream) throw new Error('the channel stream has no destination');
    await stopWithBlock(stream, 'qu', threeParts);

    const entries = queuedEntries();
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    expect(entry.attempts).toBe(0);
    expect(entry.inFlight).toBeUndefined();
    expect(entry.holdUntil).toBeUndefined();
    expect(entry.dueAt).toBe(entry.queuedAt);
    expect(entry.parts).toHaveLength(chunkBlock(threeParts, 2000).length - 2);
  });

  it('logs a block that goes out ahead of queued replies when the chat queue refuses it', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    expect(enqueueChat({
      purpose: 'reply',
      platform: 'telegram',
      target: '123:42',
      event: 'channel-block',
      ownerSessionId: 'older',
      sessionIds: ['older'],
      parts: ['older part'],
      failed: { delivered: 'unknown' },
    })).toBe(true);
    const logs: string[] = [];
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
      queueReply: () => false,
      log: (message) => logs.push(message),
    });
    await feed(stream, 'UserPromptSubmit', 'ahead', 0);
    await feed(stream, 'Stop', 'ahead', 1000, { last_assistant_message: 'final answer' });
    expect(count('sendMessage')).toBe(1);
    expect(logs).toEqual(['channel block telegram: chat queue refused the block; it goes out ahead of queued replies']);
  });

  it('drops a refused block whose session turns off-record while the chat answers, without queuing it', async () => {
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = join(base, 'jev');
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const queued: string[][] = [];
    const refusedAsOffRecord = async (): Promise<HttpResponse> => {
      setOffRecord({ sessionId: 'obr', offRecord: true }, process.env);
      return { status: 429, body: JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 30 } }) };
    };
    const stream = new ChannelStream({
      flags: new Set(['blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, laterSendsRefused(refusedAsOffRecord))],
      queueReply: (_destination, parts) => {
        queued.push(parts);
        return true;
      },
    });
    await stopWithBlock(stream, 'obr', threeParts);
    expect(count('sendMessage')).toBe(2);
    expect(queued).toEqual([]);
  });
});

describe('channel transport failure hints', () => {
  const request: HttpRequest = {
    method: 'POST',
    url: 'https://discord.com/api/v10/channels/1/messages',
    headers: {},
  };

  it('wraps a fetch connection failure with the network retry hint', async () => {
    const refused = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(refused));

    const failure = await defaultChannelHttp(request).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(SendNetworkError);
    expect((failure as SendNetworkError).retry).toEqual({ delivered: 'no' });
  });

  it('wraps a fetch read failure as an unknown delivery', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      status: 200,
      text: async () => { throw new DOMException('timed out', 'TimeoutError'); },
    }));

    const failure = await defaultChannelHttp(request).then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(SendNetworkError);
    expect((failure as SendNetworkError).retry).toEqual({ delivered: 'unknown' });
  });

  it.each([[400, undefined], [429, { delivered: 'no', afterMs: 2000 }], [500, { delivered: 'unknown', afterMs: 2000 }]] as const)(
    'takes the hint of a %i answer from its status when the body cannot be read',
    async (status, retry) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        status,
        headers: new Headers({ 'retry-after': '2' }),
        text: async () => { throw new DOMException('timed out', 'TimeoutError'); },
      }));

      const failure = await discordDestination({ botToken: 'B', channelId: '1' }, defaultChannelHttp)
        .sendText('hi', false)
        .then(() => undefined, (error: unknown) => error);

      expect(failure).toBeInstanceOf(ChannelApiError);
      expect((failure as ChannelApiError).retry).toEqual(retry);
    },
  );

  it('marks a malformed 200 answer from Telegram, Slack or Discord as possibly delivered', async () => {
    const malformed = async (): Promise<HttpResponse> => ({ status: 200, body: '{"ok":true' });
    const telegram = await telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, malformed)
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);
    expect(telegram).toBeInstanceOf(ChannelApiError);
    expect((telegram as ChannelApiError).retry).toEqual({ delivered: 'unknown' });

    const slack = await slackDestination({ botToken: 'xoxb-1', channelId: 'C1' }, malformed)
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);
    expect(slack).toBeInstanceOf(ChannelApiError);
    expect((slack as ChannelApiError).retry).toEqual({ delivered: 'unknown' });

    const discord = await discordDestination({ botToken: 'B', channelId: '1' }, malformed)
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);
    expect(discord).toBeInstanceOf(ChannelApiError);
    expect((discord as ChannelApiError).retry).toEqual({ delivered: 'unknown' });
  });

  it.each([
    ['Telegram', () => telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, async (): Promise<HttpResponse> => ({ status: 200, body: '{}' }))],
    ['Slack', () => slackDestination({ botToken: 'xoxb-1', channelId: 'C1' }, async (): Promise<HttpResponse> => ({ status: 200, body: '{}' }))],
  ])('marks a 2xx %s reply without ok as possibly delivered', async (_platform, destination) => {
    const failure = await destination()
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ChannelApiError);
    expect((failure as ChannelApiError).retry).toEqual({ delivered: 'unknown' });
  });

  it.each([
    ['Telegram', (http: HttpClient) => telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, http)],
    ['Slack', (http: HttpClient) => slackDestination({ botToken: 'xoxb-1', channelId: 'C1' }, http)],
    ['Discord', (http: HttpClient) => discordDestination({ botToken: 'B', channelId: '1' }, http)],
  ])('keeps the hint of a %s answer whose body is the JSON literal null', async (_platform, destination) => {
    const hintOf = async (status: number): Promise<unknown> => {
      const failure = await destination(async () => ({ status, body: 'null', retryAfter: '7' }))
        .sendText('hi', false)
        .then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ChannelApiError);
      return (failure as ChannelApiError).retry;
    };

    expect(await hintOf(429)).toEqual({ delivered: 'no', afterMs: 7000 });
    expect(await hintOf(200)).toEqual({ delivered: 'unknown' });
  });

  it('keeps a malformed 400 answer as a permanent refusal', async () => {
    const malformed = async (): Promise<HttpResponse> => ({ status: 400, body: 'bad gateway' });

    const failure = await slackDestination({ botToken: 'xoxb-1', channelId: 'C1' }, malformed)
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ChannelApiError);
    expect((failure as ChannelApiError).retry).toBeUndefined();
  });

  it.each([
    ['ratelimited', '7', { delivered: 'no', afterMs: 7000 }],
    ['invalid_auth', undefined, { delivered: 'no', refusedKey: true }],
    ['internal_error', undefined, { delivered: 'unknown' }],
    ['channel_not_found', '7', undefined],
  ] as const)('passes the Slack %s refusal hint through the slack destination', async (error, retryAfter, retry) => {
    const http: HttpClient = async () => ({
      status: 200,
      body: JSON.stringify({ ok: false, error }),
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });

    const failure = await slackDestination({ botToken: 'xoxb-1', channelId: 'C1' }, http)
      .sendText('hi', false)
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(ChannelApiError);
    expect((failure as ChannelApiError).message).toBe(`slack chat.postMessage: ${error}`);
    expect((failure as ChannelApiError).retry).toEqual(retry);
  });
});
