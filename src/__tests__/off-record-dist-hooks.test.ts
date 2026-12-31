/**
 * Off-record sessions: the hook scripts that load the built dist notification module (PreToolUse AskUserQuestion
 * and the Stop idle notice) send nothing for a session that is switched off. The dist module is a stand-in that
 * records every notify call, so the scripts are tested whatever the built dist does.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';

let tmp = '';
let pluginRoot = '';
let markerFile = '';
let logDir = '';

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'off-record-dist-hooks-'));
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
      `  appendFileSync(process.env.NOTIFY_CALLS_PATH, JSON.stringify({ event, payload }) + '\\n');\n` +
      `}\n`,
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function hookEnv(offRecordSwitch: boolean): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: join(tmp, 'home'),
    USERPROFILE: join(tmp, 'home'),
    CLAUDE_CONFIG_DIR: join(tmp, 'home', '.claude'),
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    OMC_STATE_DIR: join(tmp, 'state'),
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    NOTIFY_CALLS_PATH: markerFile,
  };
  if (offRecordSwitch) env.OMC_OFF_RECORD = '1';
  return env;
}

function switchOff(): void {
  expect(setOffRecord({ sessionId: SESSION, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir })).toBe(true);
}

function notifyCalls(): Array<{ event: string }> {
  return existsSync(markerFile)
    ? readFileSync(markerFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string })
    : [];
}

/** Cooldown files the Stop hook wrote under the test directory: it writes one only after it has started the notice child. */
function cooldownFiles(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === 'idle-notif-cooldown.json') found.push(path);
    }
  };
  walk(tmp);
  return found;
}

function runAskUserQuestion(offRecordSwitch: boolean) {
  return spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs')], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: SESSION,
      cwd: join(tmp, 'project'),
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'where is the key?' }] },
    }),
    env: hookEnv(offRecordSwitch),
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function runStop(offRecordSwitch: boolean) {
  return spawnSync(
    process.execPath,
    [join(process.cwd(), 'scripts', 'run.cjs'), join(process.cwd(), 'scripts', 'persistent-mode.mjs')],
    {
      input: JSON.stringify({ cwd: join(tmp, 'project'), session_id: SESSION, last_assistant_message: 'done' }),
      env: hookEnv(offRecordSwitch),
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    },
  );
}

async function waitForCalls(count: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (notifyCalls().length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe('off-record sessions and the hooks that load the dist notification module', () => {
  it('PreToolUse AskUserQuestion sends no notification for an off-record session', async () => {
    switchOff();
    const run = runAskUserQuestion(true);
    expect(run.status).toBe(0);
    // A child started late would write its call after the hook exits: allow for that before asserting none.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('control: PreToolUse AskUserQuestion notifies when the session is not off-record', async () => {
    const run = runAskUserQuestion(true);
    expect(run.status).toBe(0);
    // The detached child that sends the notice writes its call after the hook has exited: wait for that write.
    await waitForCalls(1, 10_000);
    expect(notifyCalls().map((call) => call.event)).toEqual(['ask-user-question']);
  }, 60_000);

  it('control: the marker is ignored when the off-record switch is unset', async () => {
    switchOff();
    const run = runAskUserQuestion(false);
    expect(run.status).toBe(0);
    // The detached child that sends the notice writes its call after the hook has exited: wait for that write.
    await waitForCalls(1, 10_000);
    expect(notifyCalls().map((call) => call.event)).toEqual(['ask-user-question']);
  }, 60_000);

  it('the Stop hook sends no idle notification for an off-record session', () => {
    switchOff();
    const run = runStop(true);
    expect(run.status).toBe(0);
    // The hook writes the cooldown file before it exits, and only when it has started the notice child: no wait is needed.
    expect(cooldownFiles()).toEqual([]);
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('control: the Stop hook sends the idle notification when the session is not off-record', async () => {
    const run = runStop(true);
    expect(run.status).toBe(0);
    await waitForCalls(1, 5000);
    expect(cooldownFiles()).toHaveLength(1);
    expect(notifyCalls().map((call) => call.event)).toEqual(['session-idle']);
  }, 60_000);
});
