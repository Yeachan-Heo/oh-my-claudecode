/**
 * Hooks that settle or drop the chat notes of a session (opt-in: OMC_NOTIFY_OUTBOX=1). The dist module is a stand-in that
 * records each settleAlert call; a call can only come from a child process that loaded it, so the records show whether a
 * process ran. Without the switch nothing may run.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { dropQueuedIdle, settleAskFromHook } from '../../scripts/lib/settle-ask.mjs';

const SESSION = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const QUESTION = 'which branch is safe to delete?';
const SETTLE_WAIT_MS = 1500;

interface SettleCall {
  argv: string[];
  subject: string;
  outcome: string;
  options: { id?: string };
}

let tmp = '';
let pluginRoot = '';
let omcHome = '';
let settleCallsFile = '';
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  savedEnv = { ...process.env };
  tmp = mkdtempSync(join(tmpdir(), 'settle-ask-hook-'));
  pluginRoot = join(tmp, 'plugin');
  omcHome = join(tmp, 'omc');
  settleCallsFile = join(tmp, 'settle-calls.jsonl');
  mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
  mkdirSync(join(tmp, 'home'), { recursive: true });
  mkdirSync(join(tmp, 'project'), { recursive: true });
  writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  writeStandIn();
  delete process.env.OMC_NOTIFY_OUTBOX;
  process.env.OMC_HOME = omcHome;
  process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
  process.env.SETTLE_CALLS_PATH = settleCallsFile;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(tmp, { recursive: true, force: true });
});

function writeStandIn(): void {
  writeFileSync(
    join(pluginRoot, 'dist', 'notifications', 'open-alerts.js'),
    `import { appendFileSync } from 'node:fs';\n` +
      `export async function settleAlert(subject, outcome, options) {\n` +
      `  const call = { argv: process.argv.slice(1), subject, outcome, options };\n` +
      `  appendFileSync(process.env.SETTLE_CALLS_PATH, JSON.stringify(call) + '\\n');\n` +
      `}\n`,
  );
}

function stateDir(...segments: string[]): string {
  return join(omcHome, 'state', ...segments);
}

function recordFileOf(subject: string): string {
  return stateDir('notify-open', `${createHash('sha256').update(subject).digest('hex').slice(0, 32)}.json`);
}

/** An open question: its record holds the id and the message the question was sent with. */
function writeOpenQuestion(sessionId: string, id: string): void {
  mkdirSync(stateDir('notify-open'), { recursive: true });
  writeFileSync(
    recordFileOf(`ask:${sessionId}`),
    JSON.stringify({
      v: 1,
      id,
      subject: `ask:${sessionId}`,
      createdAt: new Date().toISOString(),
      sessionIds: [sessionId],
      messages: [{ platform: 'telegram', target: 'chat', event: 'ask-user-question', messageId: '7', text: QUESTION }],
    }),
  );
}

/** A chat queue entry of one session; the file name is the entry id. */
function writeQueuedEntry(name: string, event: string, ownerSessionId: string): string {
  const dir = stateDir('notify-outbox', 'chat');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${name}.json`);
  const now = new Date().toISOString();
  writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      id: name,
      purpose: 'alert',
      platform: 'telegram',
      target: 'chat',
      event,
      ownerSessionId,
      sessionIds: [ownerSessionId],
      queuedAt: now,
      dueAt: now,
      attempts: 0,
      unknownTries: 0,
      parts: ['text'],
    }),
  );
  return file;
}

function settleCalls(): SettleCall[] {
  return existsSync(settleCallsFile)
    ? readFileSync(settleCallsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as SettleCall)
    : [];
}

async function waitForCalls(count: number, ms = 10_000): Promise<SettleCall[]> {
  const deadline = Date.now() + ms;
  while (settleCalls().length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return settleCalls();
}

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  return {
    ...base,
    HOME: join(tmp, 'home'),
    USERPROFILE: join(tmp, 'home'),
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    OMC_HOME: omcHome,
    OMC_JEV_LOG_DIR: join(tmp, 'jev-logs'),
    OMC_JEV_QUIET: '1',
    SETTLE_CALLS_PATH: settleCallsFile,
    ...extra,
  };
}

function runHook(script: string, payload: Record<string, unknown>, extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [join(process.cwd(), 'scripts', script)], {
    input: JSON.stringify({ session_id: SESSION, cwd: join(tmp, 'project'), ...payload }),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
}

function askAnsweredPayload(): Record<string, unknown> {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: 'AskUserQuestion',
    tool_use_id: 'tool-ask-1',
    tool_input: { questions: [{ question: QUESTION }] },
    tool_response: {},
  };
}

function bashPayload(): Record<string, unknown> {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_use_id: 'tool-bash-1',
    tool_input: { command: 'ls' },
    tool_response: { stdout: '', stderr: '', exit_code: 0 },
  };
}

describe('settleAskFromHook', () => {
  it('closes the open question by its id in a child that loads the built module', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    writeOpenQuestion(SESSION, 'question-1');
    settleAskFromHook(SESSION, 'answered');
    const calls = await waitForCalls(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ subject: `ask:${SESSION}`, outcome: 'answered', options: { id: 'question-1' } });
    // The question text never reaches the child's arguments.
    expect(JSON.stringify(calls[0].argv)).not.toContain(QUESTION);
  });

  it('starts nothing without OMC_NOTIFY_OUTBOX=1, even with an open question', async () => {
    writeOpenQuestion(SESSION, 'question-1');
    expect(() => settleAskFromHook(SESSION, 'closed')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);
  });

  it('starts nothing when no question is open for the session', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    settleAskFromHook(SESSION, 'answered');
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);
  });

  it('starts nothing and does not throw when the record is damaged', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    mkdirSync(stateDir('notify-open'), { recursive: true });
    writeFileSync(recordFileOf(`ask:${SESSION}`), '{ not json');
    expect(() => settleAskFromHook(SESSION, 'answered')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);
  });

  it('does not throw and starts nothing when the built module is missing', async () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    writeOpenQuestion(SESSION, 'question-1');
    rmSync(join(pluginRoot, 'dist'), { recursive: true, force: true });
    expect(() => settleAskFromHook(SESSION, 'answered')).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);
  });
});

describe('dropQueuedIdle', () => {
  it('removes the idle notices of its own session and keeps the other ones', () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const own = writeQueuedEntry('own-idle', 'session-idle', SESSION);
    const other = writeQueuedEntry('other-idle', 'session-idle', OTHER);
    const question = writeQueuedEntry('own-question', 'ask-user-question', SESSION);
    dropQueuedIdle(SESSION);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(existsSync(question)).toBe(true);
  });

  it('leaves the entries untouched without OMC_NOTIFY_OUTBOX=1', () => {
    const own = writeQueuedEntry('own-idle', 'session-idle', SESSION);
    expect(() => dropQueuedIdle(SESSION)).not.toThrow();
    expect(existsSync(own)).toBe(true);
  });

  it('skips busy entries at once, whatever their number, and removes the free one', () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const busy = Array.from({ length: 50 }, (_, index) => writeQueuedEntry(`busy-idle-${index}`, 'session-idle', SESSION));
    for (const file of busy) writeFileSync(`${file}.lock`, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
    const free = writeQueuedEntry('free-idle', 'session-idle', SESSION);
    const started = Date.now();
    expect(() => dropQueuedIdle(SESSION)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(1_000);
    for (const file of busy) {
      expect(existsSync(file)).toBe(true);
      expect(existsSync(`${file}.lock`)).toBe(true);
    }
    expect(existsSync(free)).toBe(false);
  });

  it('does not take over an old lock: the entry and the lock stay', () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    const own = writeQueuedEntry('own-idle', 'session-idle', SESSION);
    const lock = `${own}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: 999_999, timestamp: 0 }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    dropQueuedIdle(SESSION);
    expect(existsSync(own)).toBe(true);
    expect(existsSync(lock)).toBe(true);
  });

  it('does not throw when the queue directory cannot be read', () => {
    process.env.OMC_NOTIFY_OUTBOX = '1';
    mkdirSync(stateDir('notify-outbox'), { recursive: true });
    writeFileSync(stateDir('notify-outbox', 'chat'), 'not a directory');
    expect(() => dropQueuedIdle(SESSION)).not.toThrow();
  });
});

describe('hooks that settle the question', () => {
  it('post-tool-verifier answers the open question on AskUserQuestion and not on Bash', async () => {
    writeOpenQuestion(SESSION, 'question-1');
    const bash = runHook('post-tool-verifier.mjs', bashPayload(), { OMC_NOTIFY_OUTBOX: '1' });
    expect(bash.status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);

    const ask = runHook('post-tool-verifier.mjs', askAnsweredPayload(), { OMC_NOTIFY_OUTBOX: '1' });
    expect(ask.status).toBe(0);
    const calls = await waitForCalls(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ subject: `ask:${SESSION}`, outcome: 'answered', options: { id: 'question-1' } });
  }, 90_000);

  it('post-tool-verifier starts nothing on AskUserQuestion without OMC_NOTIFY_OUTBOX=1', async () => {
    writeOpenQuestion(SESSION, 'question-1');
    const run = runHook('post-tool-verifier.mjs', askAnsweredPayload());
    expect(run.status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_WAIT_MS));
    expect(settleCalls()).toEqual([]);
  }, 60_000);

  it('post-tool-use-failure closes the open question when its AskUserQuestion fails', async () => {
    writeOpenQuestion(SESSION, 'question-1');
    const run = runHook(
      'post-tool-use-failure.mjs',
      {
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tool-ask-2',
        tool_input: { questions: [{ question: QUESTION }] },
        error: 'The user declined to answer',
      },
      { OMC_NOTIFY_OUTBOX: '1' },
    );
    expect(run.status).toBe(0);
    const calls = await waitForCalls(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ subject: `ask:${SESSION}`, outcome: 'closed', options: { id: 'question-1' } });
  }, 90_000);

  it('pending-ask closes the open question as closed on an interrupt', async () => {
    writeOpenQuestion(SESSION, 'question-1');
    const run = runHook('pending-ask.mjs', { hook_event_name: 'Interrupt' }, { OMC_NOTIFY_OUTBOX: '1' });
    expect(run.status).toBe(0);
    const calls = await waitForCalls(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ subject: `ask:${SESSION}`, outcome: 'closed', options: { id: 'question-1' } });
  }, 90_000);

  it('keyword-detector drops the idle notices of its session and keeps another session\'s', () => {
    const own = writeQueuedEntry('own-idle', 'session-idle', SESSION);
    const other = writeQueuedEntry('other-idle', 'session-idle', OTHER);
    const run = runHook(
      'keyword-detector.mjs',
      { hook_event_name: 'UserPromptSubmit', prompt: 'hello' },
      { OMC_NOTIFY_OUTBOX: '1' },
    );
    expect(run.status).toBe(0);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
  }, 90_000);

  it('keyword-detector leaves the queue alone without OMC_NOTIFY_OUTBOX=1', () => {
    const own = writeQueuedEntry('own-idle', 'session-idle', SESSION);
    const run = runHook('keyword-detector.mjs', { hook_event_name: 'UserPromptSubmit', prompt: 'hello' });
    expect(run.status).toBe(0);
    expect(existsSync(own)).toBe(true);
    expect(readdirSync(stateDir('notify-outbox', 'chat'))).toEqual(['own-idle.json']);
  }, 90_000);
});
