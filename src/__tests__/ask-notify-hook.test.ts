/**
 * The PreToolUse AskUserQuestion notice is sent by a detached child, so the hook exits without waiting for the network.
 * The dist module is a stand-in: its notify call waits NOTIFY_DELAY_MS before it records the call, the way a chat server
 * that does not answer would hold it.
 */

import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { dispatchNotificationAndHandOver, dispatchNotificationInBackground } from '../../scripts/lib/notify-background.mjs';

const SESSION = '22222222-2222-4222-8222-222222222222';
const QUESTION = 'where is the key?';

let tmp = '';
let pluginRoot = '';
let markerFile = '';
let logDir = '';
let savedEnv: NodeJS.ProcessEnv = {};

beforeEach(() => {
  savedEnv = { ...process.env };
  tmp = mkdtempSync(join(tmpdir(), 'ask-notify-hook-'));
  pluginRoot = join(tmp, 'plugin');
  markerFile = join(tmp, 'notify-calls.jsonl');
  logDir = join(tmp, 'jev-logs');
  mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
  mkdirSync(join(tmp, 'home', '.claude'), { recursive: true });
  mkdirSync(join(tmp, 'project'), { recursive: true });
  writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(pluginRoot, 'dist', 'notifications', 'index.js'),
    `import { appendFileSync } from 'node:fs';\n` +
      `export async function notify(event, payload) {\n` +
      `  await new Promise((resolve) => setTimeout(resolve, Number(process.env.NOTIFY_DELAY_MS || 0)));\n` +
      `  appendFileSync(process.env.NOTIFY_CALLS_PATH, JSON.stringify({ event, payload }) + '\\n');\n` +
      `}\n`,
  );
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  return {
    ...base,
    HOME: join(tmp, 'home'),
    USERPROFILE: join(tmp, 'home'),
    CLAUDE_CONFIG_DIR: join(tmp, 'home', '.claude'),
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    OMC_STATE_DIR: join(tmp, 'state'),
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    NOTIFY_CALLS_PATH: markerFile,
    NOTIFY_DELAY_MS: '0',
    ...extra,
  };
}

function runAskUserQuestion(extra: Record<string, string>) {
  return spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs')], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: SESSION,
      cwd: join(tmp, 'project'),
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: QUESTION }] },
    }),
    env: hookEnv(extra),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function notifyCalls(): Array<{ event: string; payload: unknown }> {
  return existsSync(markerFile)
    ? readFileSync(markerFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string; payload: unknown })
    : [];
}

async function waitForCalls(count: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (notifyCalls().length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('PreToolUse AskUserQuestion notice', () => {
  it('the hook exits before a notify call that is still waiting on the network finishes', async () => {
    const started = Date.now();
    const run = runAskUserQuestion({ NOTIFY_DELAY_MS: '5000' });
    const elapsed = Date.now() - started;
    expect(run.status).toBe(0);
    // Before the change the hook awaited the module in-process, so it lasted as long as the 5 s call it made. A cold node
    // start can take over 2 s, so the bound is 4 s: still well under the 5 s the stand-in waits.
    expect(elapsed).toBeLessThan(4000);
    await waitForCalls(1, 15_000);
    expect(notifyCalls()).toEqual([
      { event: 'ask-user-question', payload: { sessionId: SESSION, projectPath: expect.any(String), question: QUESTION } },
    ]);
  }, 60_000);

  it('OMC_NOTIFY=0 sends nothing', async () => {
    const run = runAskUserQuestion({ OMC_NOTIFY: '0' });
    expect(run.status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('an off-record session sends nothing', async () => {
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir })).toBe(true);
    const run = runAskUserQuestion({ OMC_OFF_RECORD: '1' });
    expect(run.status).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(notifyCalls()).toEqual([]);
  }, 60_000);
});

describe('notify-background dispatch', () => {
  it('starts nothing and returns false when OMC_NOTIFY=0', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    process.env.OMC_NOTIFY = '0';
    expect(dispatchNotificationInBackground('session-idle', { sessionId: SESSION })).toBe(false);
    expect(await dispatchNotificationAndHandOver('session-idle', { sessionId: SESSION })).toBe(false);
  });

  it('starts nothing and returns false for an off-record session', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    process.env.OMC_OFF_RECORD = '1';
    process.env.OMC_JEV_LOG_DIR = logDir;
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, process.env)).toBe(true);
    expect(dispatchNotificationInBackground('session-idle', { sessionId: SESSION })).toBe(false);
    expect(await dispatchNotificationAndHandOver('session-idle', { sessionId: SESSION })).toBe(false);
  });

  it('returns false when the plugin root has no built notification module', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = join(tmp, 'no-such-plugin');
    expect(dispatchNotificationInBackground('session-idle', { sessionId: SESSION })).toBe(false);
    expect(await dispatchNotificationAndHandOver('session-idle', { sessionId: SESSION })).toBe(false);
  });

  it('hands over without waiting for a slow notify call and resolves true', async () => {
    process.env.CLAUDE_PLUGIN_ROOT = pluginRoot;
    process.env.NOTIFY_CALLS_PATH = markerFile;
    process.env.NOTIFY_DELAY_MS = '5000';
    delete process.env.OMC_NOTIFY;
    const started = Date.now();
    const sent = await dispatchNotificationAndHandOver('session-idle', { sessionId: SESSION, projectPath: tmp });
    expect(sent).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  }, 20_000);
});
