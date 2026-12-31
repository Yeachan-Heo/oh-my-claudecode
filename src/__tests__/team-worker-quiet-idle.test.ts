/**
 * A team worker whose leader set OMC_TEAM_WORKER_NOTIFY=0 sends no session-idle notice from the Stop hook, and it records
 * no idle cooldown: the cooldown is shared, so a worker's record would skip the leader's own notice that follows it.
 * The dist notification module is a stand-in that records every notify call.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

// The bridge case calls processHook in this process: the persistent-mode decisions and the detached dispatch are replaced, the bridge is not.
vi.mock('../hooks/persistent-mode/index.js', () => ({
  checkPersistentModes: vi.fn().mockResolvedValue({ mode: 'none', message: '' }),
  createHookOutput: vi.fn().mockReturnValue({ continue: true }),
  shouldWakeOpenClawOnStop: vi.fn().mockReturnValue(false),
  shouldSendIdleNotification: vi.fn().mockReturnValue(true),
  recordIdleNotificationSent: vi.fn(),
  getIdleNotificationCooldownSeconds: vi.fn().mockReturnValue(60),
}));

vi.mock('../hooks/todo-continuation/index.js', () => ({
  isExplicitCancelCommand: vi.fn().mockReturnValue(false),
  isAuthenticationError: vi.fn().mockReturnValue(false),
}));

vi.mock('../hooks/background-notifications.js', () => ({
  dispatchNotificationInBackground: vi.fn(),
}));

import { spawnSync } from 'child_process';
import { dispatchNotificationInBackground } from '../hooks/background-notifications.js';
import { processHook, resetSkipHooksCache } from '../hooks/bridge.js';
import * as persistentMode from '../hooks/persistent-mode/index.js';

const SESSION = '22222222-2222-4222-8222-222222222222';
const WORKER = 't1/worker-1';

let tmp = '';
let pluginRoot = '';
let markerFile = '';
let logDir = '';
let project = '';

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'team-worker-quiet-idle-'));
  pluginRoot = join(tmp, 'plugin');
  markerFile = join(tmp, 'notify-calls.jsonl');
  logDir = join(tmp, 'jev-logs');
  project = join(tmp, 'project');
  mkdirSync(join(pluginRoot, 'dist', 'notifications'), { recursive: true });
  mkdirSync(join(tmp, 'home', '.claude'), { recursive: true });
  mkdirSync(project, { recursive: true });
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

function hookEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(OMC_|OMX_|TYPESAFE_|CLAUDE|ANTHROPIC_|DISABLE_OMC|CODEX)/i.test(key)),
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
    ...extra,
  };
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

function runStop(extra: Record<string, string>) {
  return spawnSync(
    process.execPath,
    [join(process.cwd(), 'scripts', 'run.cjs'), join(process.cwd(), 'scripts', 'persistent-mode.mjs')],
    {
      input: JSON.stringify({ cwd: project, session_id: SESSION, last_assistant_message: 'done' }),
      env: hookEnv(extra),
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

/** A detached notice child writes its call after the hook has exited: wait long enough for a late one before asserting none. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 1500));

describe('team worker with OMC_TEAM_WORKER_NOTIFY=0 on the session-idle Stop path', () => {
  it('a quiet worker records no cooldown and sends nothing, and the leader Stop in the same state still sends', async () => {
    const worker = runStop({ OMC_TEAM_WORKER: WORKER, OMC_TEAM_WORKER_NOTIFY: '0' });
    expect(worker.status).toBe(0);
    await settle();
    expect(cooldownFiles()).toEqual([]);
    expect(notifyCalls()).toEqual([]);

    const leader = runStop({ OMC_TEAM_WORKER_NOTIFY: '0' });
    expect(leader.status).toBe(0);
    await waitForCalls(1, 10_000);
    expect(cooldownFiles()).toHaveLength(1);
    expect(notifyCalls().map((call) => call.event)).toEqual(['session-idle']);
  }, 60_000);

  it('an OMX team worker with the switch at 0 is quiet too', async () => {
    const worker = runStop({ OMX_TEAM_WORKER: WORKER, OMC_TEAM_WORKER_NOTIFY: '0' });
    expect(worker.status).toBe(0);
    await settle();
    expect(cooldownFiles()).toEqual([]);
    expect(notifyCalls()).toEqual([]);
  }, 60_000);

  it('control: without the switch a team worker sends the idle notice and records the cooldown, as before', async () => {
    const worker = runStop({ OMC_TEAM_WORKER: WORKER });
    expect(worker.status).toBe(0);
    await waitForCalls(1, 10_000);
    expect(cooldownFiles()).toHaveLength(1);
    expect(notifyCalls().map((call) => call.event)).toEqual(['session-idle']);
  }, 60_000);
});

describe('team worker with OMC_TEAM_WORKER_NOTIFY=0 on the session-idle path of processPersistentMode', () => {
  let bridgeProject = '';

  beforeEach(() => {
    vi.clearAllMocks();
    bridgeProject = mkdtempSync(join(tmpdir(), 'team-worker-quiet-bridge-'));
    spawnSync('git', ['init'], { cwd: bridgeProject, stdio: 'ignore' });
    resetSkipHooksCache();
    vi.stubEnv('OMC_TEAM_WORKER', '');
    vi.stubEnv('OMX_TEAM_WORKER', '');
    vi.stubEnv('OMC_TEAM_WORKER_NOTIFY', '');
    vi.stubEnv('DISABLE_OMC', '');
    vi.stubEnv('OMC_SKIP_HOOKS', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(bridgeProject, { recursive: true, force: true });
  });

  it('a quiet worker records no idle cooldown and dispatches nothing, and a leader with the same switch still sends', async () => {
    vi.stubEnv('OMC_TEAM_WORKER', WORKER);
    vi.stubEnv('OMC_TEAM_WORKER_NOTIFY', '0');
    await processHook('persistent-mode', { sessionId: SESSION, directory: bridgeProject });
    expect(persistentMode.recordIdleNotificationSent).not.toHaveBeenCalled();
    expect(dispatchNotificationInBackground).not.toHaveBeenCalled();

    vi.stubEnv('OMC_TEAM_WORKER', '');
    await processHook('persistent-mode', { sessionId: SESSION, directory: bridgeProject });
    expect(persistentMode.recordIdleNotificationSent).toHaveBeenCalledTimes(1);
    expect(dispatchNotificationInBackground).toHaveBeenCalledWith('session-idle', expect.objectContaining({ sessionId: SESSION }));
  });

  it('an OMX team worker with the switch at 0 records nothing and dispatches nothing', async () => {
    vi.stubEnv('OMX_TEAM_WORKER', WORKER);
    vi.stubEnv('OMC_TEAM_WORKER_NOTIFY', '0');
    await processHook('persistent-mode', { sessionId: SESSION, directory: bridgeProject });
    expect(persistentMode.recordIdleNotificationSent).not.toHaveBeenCalled();
    expect(dispatchNotificationInBackground).not.toHaveBeenCalled();
  });

  it('control: without the switch a team worker records the cooldown and dispatches, as before', async () => {
    vi.stubEnv('OMC_TEAM_WORKER', WORKER);
    await processHook('persistent-mode', { sessionId: SESSION, directory: bridgeProject });
    expect(persistentMode.recordIdleNotificationSent).toHaveBeenCalledTimes(1);
    expect(dispatchNotificationInBackground).toHaveBeenCalledWith('session-idle', expect.objectContaining({ sessionId: SESSION }));
  });
});
