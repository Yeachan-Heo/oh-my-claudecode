/**
 * The turn-failed alert (scripts/turn-failed-notify.mjs, started through scripts/run.cjs): it starts only with a chat switch and an
 * enabled events.turn-failed entry, and the script checks the same gate itself, so a direct run without them writes and sends nothing.
 * It sends one alert per key within 10 minutes, and nothing for an off-record session or an account worker. The built dist module is
 * a stand-in that records every notify call.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { setOffRecord } from '../../scripts/lib/off-record-gate.mjs';
import { describeTurnFailure } from '../../scripts/lib/turn-failure.mjs';
import { BUILTIN_PLATFORM_ADAPTERS } from '../notifications/platforms/builtin.js';
import { platformSwitchName } from '../notifications/platforms/registry.js';

const require = createRequire(import.meta.url);
const runner = require('../../scripts/run.cjs');
const workerAlertEnv = require('../../scripts/lib/worker-alert-env.cjs');

const SESSION = '22222222-2222-4222-8222-222222222222';
const SCRIPT = 'turn-failed-notify.mjs';
const SENT_KEY = `${SESSION}:rate_limit`;
const LIMIT_TEXT = "You've hit your session limit · resets 3:45pm";
const SENTENCE = 'Turn stopped: session limit reached, resets 3:45pm.';
const MINUTE = 60_000;
const TURN_FAILED_CONFIG = { notifications: { enabled: true, events: { 'turn-failed': { enabled: true } } } };
const SESSION_ONLY_CONFIG = { notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } };

let tmp = '';
let pluginRoot = '';
let claudeDir = '';
let omcHome = '';
let project = '';
let markerFile = '';
let logDir = '';

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'turn-failed-notify-')));
  pluginRoot = join(tmp, 'plugin');
  claudeDir = join(tmp, 'home', '.claude');
  omcHome = join(tmp, 'omc-home');
  project = join(tmp, 'project');
  markerFile = join(tmp, 'notify-calls.jsonl');
  logDir = join(tmp, 'jev-logs');
  mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(pluginRoot, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(
    join(pluginRoot, 'dist', 'notifications', 'index.js'),
    `import { appendFileSync } from 'node:fs';\n` +
      `export async function notify(event, payload) {\n` +
      `  appendFileSync(process.env.NOTIFY_CALLS_PATH, JSON.stringify({ event, payload }) + '\\n');\n` +
      `}\n`,
  );
  writeConfig({ notifications: { enabled: true, events: { 'turn-failed': { enabled: true } } } });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function writeConfig(config: unknown): void {
  writeFileSync(join(claudeDir, '.omc-config.json'), JSON.stringify(config));
}

function stopFailure(): Record<string, unknown> {
  return { hook_event_name: 'StopFailure', session_id: SESSION, cwd: project, error: 'rate_limit', last_assistant_message: LIMIT_TEXT };
}

function hookEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
  );
  return {
    ...base,
    HOME: join(tmp, 'home'),
    USERPROFILE: join(tmp, 'home'),
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_PLUGIN_ROOT: pluginRoot,
    OMC_HOME: omcHome,
    OMC_TELEGRAM: '1',
    OMC_JEV_LOG_DIR: logDir,
    OMC_JEV_QUIET: '1',
    NOTIFY_CALLS_PATH: markerFile,
    ...extra,
  };
}

function runStopFailure(env: NodeJS.ProcessEnv = hookEnv(), payload: Record<string, unknown> = stopFailure()) {
  return spawnSync(process.execPath, [join(process.cwd(), 'scripts', 'run.cjs'), join(process.cwd(), 'scripts', SCRIPT)], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

/** The script on its own, as a direct run: no run.cjs in front of it, so the script's own gate decides. */
function runScriptDirect(env: NodeJS.ProcessEnv = hookEnv(), payload: Record<string, unknown> = stopFailure()) {
  return spawnSync(process.execPath, [join(process.cwd(), 'scripts', SCRIPT)], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

function notifyCalls(): Array<{ event: string; payload: Record<string, unknown>; telegram?: string | null }> {
  return existsSync(markerFile)
    ? readFileSync(markerFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { event: string; payload: Record<string, unknown>; telegram?: string | null })
    : [];
}

function sentFile(): string {
  return join(omcHome, 'state', 'turn-failed-notified.json');
}

function seedSent(entries: Record<string, number>): void {
  mkdirSync(join(omcHome, 'state'), { recursive: true });
  writeFileSync(sentFile(), JSON.stringify(entries));
}

async function waitForCalls(count: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (notifyCalls().length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The detached notify child writes after run.cjs has exited: a short wait shows that nothing more will be written. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 1500));
}

describe('turn-failed precheck in run.cjs', () => {
  const target = join(process.cwd(), 'scripts', SCRIPT);

  it('exits before the script starts with an empty environment', () => {
    expect(runner.turnFailedPreCheck(target, {})).toBe(0);
  });

  it('starts the script with a chat switch and an enabled entry', () => {
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', CLAUDE_CONFIG_DIR: claudeDir })).toBeNull();
  });

  it('exits with a chat switch but no events.turn-failed entry', () => {
    writeConfig({ notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } });
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', CLAUDE_CONFIG_DIR: claudeDir })).toBe(0);
  });

  it('exits when the hook file turns the entry off', () => {
    writeFileSync(join(claudeDir, 'omc_config.hook.json'), JSON.stringify({ enabled: true, events: { 'turn-failed': { enabled: false } } }));
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', CLAUDE_CONFIG_DIR: claudeDir })).toBe(0);
  });

  it('exits with OMC_NOTIFY=0, and for an account worker', () => {
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', OMC_NOTIFY: '0', CLAUDE_CONFIG_DIR: claudeDir })).toBe(0);
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', OMC_ACCOUNTS_WORKER_ID: 'w-1', CLAUDE_CONFIG_DIR: claudeDir })).toBe(0);
  });

  it('reads the profile and the chat switch from OMC_WORKER_ALERT_ENV', () => {
    writeConfig({ notifications: { enabled: false }, notificationProfiles: { work: { enabled: true, events: { 'turn-failed': { enabled: true } } } } });
    const alert = JSON.stringify({ OMC_TELEGRAM: '1', OMC_NOTIFY_PROFILE: 'work' });
    expect(runner.turnFailedPreCheck(target, { OMC_WORKER_ALERT_ENV: alert, CLAUDE_CONFIG_DIR: claudeDir })).toBeNull();
  });

  it('exits with a malformed OMC_WORKER_ALERT_ENV and no chat switch', () => {
    expect(runner.turnFailedPreCheck(target, { OMC_WORKER_ALERT_ENV: '{not json', CLAUDE_CONFIG_DIR: claudeDir })).toBe(0);
  });

  it('expands a leading ~ in CLAUDE_CONFIG_DIR to the home directory', () => {
    const home = join(tmp, 'home');
    writeConfig(SESSION_ONLY_CONFIG);
    writeFileSync(join(home, '.omc-config.json'), JSON.stringify(TURN_FAILED_CONFIG));
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', CLAUDE_CONFIG_DIR: '~', HOME: home, USERPROFILE: home })).toBeNull();
  });

  it('expands ~/ in CLAUDE_CONFIG_DIR under the home directory', () => {
    const home = join(tmp, 'home');
    mkdirSync(join(home, 'home-cfg'), { recursive: true });
    writeConfig(SESSION_ONLY_CONFIG);
    writeFileSync(join(home, 'home-cfg', '.omc-config.json'), JSON.stringify(TURN_FAILED_CONFIG));
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', CLAUDE_CONFIG_DIR: '~/home-cfg', HOME: home, USERPROFILE: home })).toBeNull();
  });

  it('expands ~/ in OMC_CLAUDE_CONFIG_DIR when CLAUDE_CONFIG_DIR is unset', () => {
    const home = join(tmp, 'home');
    mkdirSync(join(home, 'home-cfg'), { recursive: true });
    writeConfig(SESSION_ONLY_CONFIG);
    writeFileSync(join(home, 'home-cfg', '.omc-config.json'), JSON.stringify(TURN_FAILED_CONFIG));
    expect(runner.turnFailedPreCheck(target, { OMC_TELEGRAM: '1', OMC_CLAUDE_CONFIG_DIR: '~/home-cfg', HOME: home, USERPROFILE: home })).toBeNull();
  });

  it('lists the five built-in switches and the switch of every built-in adapter, once each', () => {
    const expected = [
      'OMC_TELEGRAM',
      'OMC_DISCORD',
      'OMC_SLACK',
      'OMC_FEISHU',
      'OMC_WEBHOOK',
      ...BUILTIN_PLATFORM_ADAPTERS.map((adapter) => platformSwitchName(adapter.id)),
    ];
    expect([...workerAlertEnv.CHAT_SWITCHES].sort()).toEqual([...new Set(expected)].sort());
  });
});

describe('worker alert environment (scripts/lib/worker-alert-env.cjs)', () => {
  it('passes the lead switches and settings, never a token or a chat id', () => {
    const lead = { OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: 'tok-lead', OMC_TELEGRAM_CHAT_ID: '42', OMC_NOTIFY_PROFILE: 'work' };
    expect(JSON.parse(workerAlertEnv.leadAlertSettings(lead) as string)).toEqual({ OMC_TELEGRAM: '1', OMC_NOTIFY_PROFILE: 'work' });
  });

  it('returns undefined with OMC_NOTIFY=0, and keeps the stored lead value when no switch is set', () => {
    expect(workerAlertEnv.leadAlertSettings({ OMC_TELEGRAM: '1', OMC_NOTIFY: '0' })).toBeUndefined();
    expect(workerAlertEnv.leadAlertSettings({ OMC_WORKER_ALERT_LEAD: '{"OMC_SLACK":"1"}' })).toBe('{"OMC_SLACK":"1"}');
    expect(workerAlertEnv.leadAlertSettings({})).toBeUndefined();
  });

  it('builds the alert variable from the panel, then settings.json, then the lead, with no stream variable', () => {
    const launch = { OMC_WORKER_ALERT_LEAD: JSON.stringify({ OMC_TELEGRAM: '1', OMC_NOTIFY_PROFILE: 'work' }) };
    const panel = { OMC_TELEGRAM_BOT_TOKEN: 'tok-panel', OMC_TELEGRAM_CHAT_ID: '1', OMC_SLACK_BOT_TOKEN: 'tok-slack', OMC_CHANNEL_STREAM: '1' };
    const settings = { OMC_TELEGRAM_BOT_TOKEN: 'tok-settings' };
    const spawn = workerAlertEnv.workerAlertSpawnEnv(launch, panel, () => settings);
    expect(JSON.parse(spawn.OMC_WORKER_ALERT_ENV)).toEqual({
      OMC_TELEGRAM: '1',
      OMC_NOTIFY_PROFILE: 'work',
      OMC_TELEGRAM_BOT_TOKEN: 'tok-settings',
      OMC_TELEGRAM_CHAT_ID: '1',
      OMC_SLACK_BOT_TOKEN: 'tok-slack',
    });
  });

  it('returns nothing and reads no settings without a valid lead value', () => {
    const read = vi.fn(() => ({ OMC_TELEGRAM_BOT_TOKEN: 'x' }));
    expect(workerAlertEnv.workerAlertSpawnEnv({}, { OMC_TELEGRAM_BOT_TOKEN: 'x' }, read)).toEqual({});
    expect(workerAlertEnv.workerAlertSpawnEnv({ OMC_WORKER_ALERT_LEAD: '{bad' }, {}, read)).toEqual({});
    expect(read).not.toHaveBeenCalled();
  });

  it('fills the variables a process lacks from OMC_WORKER_ALERT_ENV, without changing its input, and ignores a malformed value', () => {
    const input = { OMC_TELEGRAM: '0', OMC_WORKER_ALERT_ENV: JSON.stringify({ OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: 'tok' }) };
    expect(workerAlertEnv.withWorkerAlertEnv(input)).toMatchObject({ OMC_TELEGRAM: '0', OMC_TELEGRAM_BOT_TOKEN: 'tok' });
    expect(input).not.toHaveProperty('OMC_TELEGRAM_BOT_TOKEN');
    expect(workerAlertEnv.withWorkerAlertEnv({ OMC_WORKER_ALERT_ENV: '{not json' })).toEqual({ OMC_WORKER_ALERT_ENV: '{not json' });
  });
});

describe('turn-failed-notify.mjs (StopFailure)', () => {
  it('sends one turn-failed alert with the reason sentence, and nothing for the same key again within 10 minutes', async () => {
    const first = runStopFailure();
    expect(first.status).toBe(0);
    expect(first.stdout).toBe('');
    await waitForCalls(1, 10_000);
    expect(notifyCalls()).toHaveLength(1);
    expect(notifyCalls()[0].event).toBe('turn-failed');
    expect(notifyCalls()[0].payload).toMatchObject({ sessionId: SESSION, projectPath: project, reason: SENTENCE });
    expect(JSON.parse(readFileSync(sentFile(), 'utf8'))).toHaveProperty([SENT_KEY]);

    const second = runStopFailure();
    expect(second.status).toBe(0);
    expect(second.stdout).toBe('');
    await settle();
    expect(notifyCalls()).toHaveLength(1);
  }, 60_000);

  it('the reason is the sentence of the turn-failure helper', () => {
    expect(describeTurnFailure(stopFailure()).sentence).toBe(SENTENCE);
  });

  it('sends again once the key was sent more than 10 minutes ago', async () => {
    seedSent({ [SENT_KEY]: Date.now() - 11 * MINUTE });
    const run = runStopFailure();
    expect(run.status).toBe(0);
    await waitForCalls(1, 10_000);
    expect(notifyCalls().map((call) => call.event)).toEqual(['turn-failed']);
  }, 60_000);

  it('sends nothing when the key was sent less than 10 minutes ago', async () => {
    seedSent({ [SENT_KEY]: Date.now() - 9 * MINUTE });
    const run = runStopFailure();
    expect(run.status).toBe(0);
    await settle();
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('keys a team worker by its team name', async () => {
    seedSent({ 'alpha-team:rate_limit': Date.now() - MINUTE });
    const run = runStopFailure(hookEnv({ OMC_TEAM_NAME: 'alpha-team' }));
    expect(run.status).toBe(0);
    await settle();
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('sends nothing, and writes no sent key, without an events.turn-failed entry', async () => {
    writeConfig({ notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } });
    const run = runStopFailure();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    await settle();
    expect(notifyCalls()).toEqual([]);
    expect(existsSync(sentFile())).toBe(false);
  }, 60_000);

  it('sends the alert on a direct run with a chat switch and the entry', async () => {
    const run = runScriptDirect();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    await waitForCalls(1, 10_000);
    expect(notifyCalls().map((call) => call.event)).toEqual(['turn-failed']);
    expect(notifyCalls()[0].payload).toMatchObject({ reason: SENTENCE });
  }, 60_000);

  it('writes no sent key and sends nothing on a direct run without a chat switch', async () => {
    const env = hookEnv();
    delete env.OMC_TELEGRAM;
    const run = runScriptDirect(env);
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    await settle();
    expect(notifyCalls()).toEqual([]);
    expect(existsSync(sentFile())).toBe(false);
  }, 60_000);

  it('writes no sent key and sends nothing on a direct run without an events.turn-failed entry', async () => {
    writeConfig({ notifications: { enabled: true, events: { 'session-stop': { enabled: true } } } });
    const run = runScriptDirect();
    expect(run.status).toBe(0);
    expect(run.stdout).toBe('');
    expect(run.stderr).toBe('');
    await settle();
    expect(notifyCalls()).toEqual([]);
    expect(existsSync(sentFile())).toBe(false);
  }, 60_000);

  it('sends nothing for an off-record session', async () => {
    expect(setOffRecord({ sessionId: SESSION, offRecord: true }, { OMC_OFF_RECORD: '1', OMC_JEV_LOG_DIR: logDir })).toBe(true);
    const run = runStopFailure(hookEnv({ OMC_OFF_RECORD: '1' }));
    expect(run.status).toBe(0);
    await settle();
    expect(notifyCalls()).toEqual([]);
    expect(existsSync(sentFile())).toBe(false);
  }, 60_000);

  it('sends nothing with OMC_NOTIFY=0, and for an account worker', async () => {
    expect(runStopFailure(hookEnv({ OMC_NOTIFY: '0' })).status).toBe(0);
    expect(runStopFailure(hookEnv({ OMC_ACCOUNTS_WORKER_ID: 'w-1' })).status).toBe(0);
    await settle();
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('ignores a malformed OMC_WORKER_ALERT_ENV: without a chat switch nothing is sent', async () => {
    const env = hookEnv({ OMC_WORKER_ALERT_ENV: '{not json' });
    delete env.OMC_TELEGRAM;
    const run = runScriptDirect(env);
    expect(run.status).toBe(0);
    await settle();
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('uses the reset time of the payload when the message names none, and passes stream_deferred on', async () => {
    const payload = { hook_event_name: 'StopFailure', session_id: SESSION, cwd: project, error: 'server_error', stream_deferred: true, reset: '3:45pm' };
    const run = runScriptDirect(hookEnv(), payload);
    expect(run.status).toBe(0);
    await waitForCalls(1, 10_000);
    expect(notifyCalls()).toHaveLength(1);
    expect(notifyCalls()[0].payload).toMatchObject({
      reason: 'Turn stopped: the Claude service failed, try again in a few minutes, resets 3:45pm.',
      streamDeferred: true,
    });
  }, 60_000);
});

describe('turn-failed-notify.mjs with the chat settings of a team worker', () => {
  it('sends one alert through the chat switch and token that the worker alert env passes, with no plugin root', async () => {
    // A copy of scripts/ with a dist stand-in beside it: the hook finds the notification module from its own location.
    const copy = join(tmp, 'copy');
    cpSync(join(process.cwd(), 'scripts'), join(copy, 'scripts'), { recursive: true });
    mkdirSync(join(copy, 'dist', 'notifications'), { recursive: true });
    writeFileSync(join(copy, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(copy, 'dist', 'notifications', 'index.js'),
      `import { appendFileSync } from 'node:fs';\n` +
        `export async function notify(event, payload) {\n` +
        `  appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ event, payload, telegram: process.env.OMC_TELEGRAM ?? null, token: process.env.OMC_TELEGRAM_BOT_TOKEN ?? null }) + '\\n');\n` +
        `}\n`,
    );
    // The lead's environment holds the token; the launch specification gets the switches and settings only, and the worker process
    // gets the token in OMC_WORKER_ALERT_ENV from the panel it starts in.
    const token = 'tok-panel-1';
    const panel = { OMC_TELEGRAM: '1', OMC_TELEGRAM_BOT_TOKEN: token, OMC_TELEGRAM_CHAT_ID: '1' };
    const launch: NodeJS.ProcessEnv = { OMC_WORKER_ALERT_LEAD: workerAlertEnv.leadAlertSettings(panel) };
    expect(JSON.stringify(launch)).not.toContain(token);
    const home = join(tmp, 'home');
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      OMC_HOME: omcHome,
      ...launch,
      ...workerAlertEnv.workerAlertSpawnEnv(launch, panel, () => ({})),
    };
    const run = spawnSync(process.execPath, [join(copy, 'scripts', SCRIPT)], {
      input: JSON.stringify(stopFailure()),
      env,
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
    });
    expect(run.status).toBe(0);
    await waitForCalls(1, 10_000);
    await settle();
    expect(notifyCalls()).toEqual([expect.objectContaining({ event: 'turn-failed', telegram: '1', token })]);
  }, 60_000);
});
