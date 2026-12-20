import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recordChannelStreamRow } from '../../../scripts/lib/progress-draft.mjs';
import { ChannelStream, createDaemonChannelStream, typingIntervalMs } from '../channel-stream.js';
import { discordDestination, slackDestination, telegramDestination, type HttpRequest, type HttpResponse } from '../channel-transports.js';

const SAVED: Record<string, string | undefined> = {};
/** Ten minutes without a progress row ends the typing action. */
const TYPING_SILENCE_MS = 10 * 60 * 1000;
const KEYS = ['OMC_CHANNEL_STREAM', 'OMC_HOME', 'OMC_STATE_DIR', 'TMUX_PANE'];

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
    onDraftSent: (platform, messageId, sessionId, tmuxPaneId) => {
      registered.push({ platform, messageId, sessionId, tmuxPaneId });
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
    expect(registered).toEqual([{ platform: 'telegram', messageId: '101', sessionId: 's1', tmuxPaneId: '%9' }]);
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

  it('deletes the draft when the user interrupts the turn', async () => {
    const stream = makeStream();
    await feed(stream, 'UserPromptSubmit', 's3', 0);
    await feed(stream, 'PostToolUse', 's3', 500, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'PostToolUse', 's3', 2000, { tool_name: 'Bash', tool_input: { command: 'ls' } });
    await feed(stream, 'Interrupt', 's3', 2500);
    expect(count('deleteMessage')).toBe(1);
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
    for (let at = 0; at <= 30000; at += 500) await stream.tick(at);
    expect(typingCalls()).toHaveLength(5);
  });

  it('stops the action after ten minutes without a row, and the turn still ends normally', async () => {
    const stream = typingStream();
    const t0 = Date.now();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't5', cwd: proj }, proj);
    await stream.tick(t0);
    for (let at = t0 + 4000; at < t0 + TYPING_SILENCE_MS; at += 4000) await stream.tick(at);
    const before = typingCalls().length;
    for (let at = t0 + TYPING_SILENCE_MS + 4000; at <= t0 + TYPING_SILENCE_MS + 20000; at += 4000) await stream.tick(at);
    expect(typingCalls()).toHaveLength(before);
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
  });

  it('stops at an interrupt and at an error', async () => {
    const stream = typingStream();
    recordChannelStreamRow('UserPromptSubmit', { session_id: 't3', cwd: proj }, proj);
    await stream.tick(0);
    recordChannelStreamRow('Interrupt', { session_id: 't3', cwd: proj }, proj);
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

describe('channel stream text blocks and the acceptance run over Telegram', () => {
  const typingCalls = () => calls.filter((call) => call.method === 'sendChatAction');
  const sentMessages = () => calls.filter((call) => call.method === 'sendMessage').map((call) => String(call.body.text));
  const blockText = `${'a'.repeat(299)}.`;

  /** Writes assistant entries of a transcript, as Claude Code writes them, timed after the turn started. */
  const writeTranscript = (path: string, entries: Array<{ uuid: string; text: string }>) => {
    const at = new Date(Date.now() + 60_000).toISOString();
    writeFileSync(path, entries.map((entry) => JSON.stringify({
      type: 'assistant',
      uuid: entry.uuid,
      timestamp: at,
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: entry.text }] },
    })).join('\n') + '\n');
  };

  /** One turn: a start, four tool calls within three seconds, a 300-character block, then the end event at 6 s. */
  async function playTurn(sid: string, endEvent: 'Stop' | 'Interrupt' | 'StopFailure', endText?: string) {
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

  it('deletes the draft on an interrupt', async () => {
    await playTurn('acc2', 'Interrupt');
    expect(count('deleteMessage')).toBe(1);
  });

  it('keeps the draft on an error', async () => {
    await playTurn('acc3', 'StopFailure');
    expect(count('deleteMessage')).toBe(0);
  });

  it('does not send a turn that ended before the daemon first saw it, and clears its pointer', async () => {
    const stream = new ChannelStream({
      flags: new Set(['progress', 'blocks']),
      destinations: [telegramDestination({ botToken: '123:TOKEN', chatId: '42' }, fakeHttp)],
    });
    recordChannelStreamRow('UserPromptSubmit', { session_id: 'old1', cwd: proj }, proj);
    recordChannelStreamRow('PostToolUse', { session_id: 'old1', cwd: proj, tool_name: 'Bash', tool_input: { command: 'ls' } }, proj);
    recordChannelStreamRow('Stop', { session_id: 'old1', cwd: proj, last_assistant_message: 'done' }, proj);
    await stream.tick(0);
    expect(calls).toHaveLength(0);
    expect(existsSync(pointerPath('old1'))).toBe(false);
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
});
