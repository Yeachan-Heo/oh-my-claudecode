import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ruleRunsFile } from '../../features/event-rules/journal.js';
import { eventWatchDaemonFile, subscriptionStateFile } from '../../features/event-watch/paths.js';
import { startSubscription } from '../../features/event-watch/websocket.js';
import { isProcessAlive, stopBackground } from '../../features/event-watch/daemon.js';
import { SERVICE_BUSY_EXIT } from '../../lib/daemon-code.js';
import { runEventWatch, type EventWatchOptions } from '../commands/event-watch.js';
import type { NotificationConfig } from '../../notifications/types.js';

// A stop whose write fails is simulated by the test; the other functions of the daemon run as they are.
vi.mock('../../features/event-watch/daemon.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/event-watch/daemon.js')>();
  return { ...actual, stopBackground: vi.fn(actual.stopBackground), isProcessAlive: vi.fn(actual.isProcessAlive) };
});

// The notification config is read from .omc-config.json at import time; the tests choose it here.
let notificationConfig: NotificationConfig | null = null;
vi.mock('../../notifications/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../notifications/config.js')>()),
  getNotificationConfig: () => notificationConfig,
}));

let root: string;
let repo: string;
let previous: Record<string, string | undefined>;

function baseOptions(overrides: Partial<EventWatchOptions> = {}): EventWatchOptions {
  return {
    git: [repo],
    interval: '15',
    staleMin: '10',
    ghStatus: false,
    foreground: false,
    ...overrides,
  };
}

/** Starts a subscription the runtime cannot open, so its state is `unsupported` at once and needs no socket. */
function startUnsupportedSubscription(name: string): void {
  startSubscription(
    { name, endpointEnv: 'GATE_WS_URL', filter: { pointer: '/type', value: 'gate' }, projection: ['/id'], adapter: [process.execPath, '-e', ''] },
    { env: {}, emit: async (): Promise<'sent'> => 'sent', WebSocketCtor: null, log: () => undefined },
  );
}

/** A live rules-only daemon: a child process that the daemon record names, with `rules: 'only'`. */
function startRulesOnlyDaemon(startedAt: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error('the rules-only stand-in did not start');
  mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
  writeFileSync(eventWatchDaemonFile(), JSON.stringify({ pid: child.pid, startedAt, rules: 'only' }));
  return child;
}

/** Writes rule-runs.jsonl with exactly these rows. */
function writeRuleRuns(rows: object[]): void {
  mkdirSync(dirname(ruleRunsFile()), { recursive: true });
  writeFileSync(ruleRunsFile(), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
}

/** A `started` row of a rule session at `at`, for the watcher that started at the record's time. */
function startedRow(run: string, at: string): object {
  return { type: 'started', at, run, ruleId: 'pr-rule-id', rule: 'pr-rule', key: `k-${run}`, title: 'Change', sessionId: `s-${run}`, cwd: '/repo', worktree: null, pid: null, start: null };
}

/** A `copying` row of a rule session at `at`: the copy of its repository is in progress, no process is started yet. */
function copyingRow(run: string, at: string): object {
  return { type: 'copying', at, run, watcher: { pid: process.pid, start: null }, ruleId: 'pr-rule-id', rule: 'pr-rule', key: `k-${run}` };
}

/** What `omc event-watch status` prints, one entry per console line. */
async function statusLines(): Promise<string[]> {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.join(' '));
  });
  try {
    expect(await runEventWatch('status', baseOptions())).toBe(0);
  } finally {
    spy.mockRestore();
  }
  return lines;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-event-watch-cli-')));
  repo = join(root, 'repo');
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', repo]);
  previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OMC_HOME: process.env.OMC_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    OMC_EVENT_WATCH: process.env.OMC_EVENT_WATCH,
    OMC_SERVICE: process.env.OMC_SERVICE,
    OMC_TELEGRAM: process.env.OMC_TELEGRAM,
    OMC_WEBHOOK: process.env.OMC_WEBHOOK,
    OMC_NOTIFY: process.env.OMC_NOTIFY,
  };
  process.env.HOME = join(root, 'home');
  process.env.USERPROFILE = process.env.HOME;
  process.env.OMC_HOME = join(root, 'omc-home');
  // start reads the eventWatch section of .omc-config.json from the Claude config dir: keep the user's own file out.
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-config');
  process.env.OMC_TELEGRAM = '1';
  notificationConfig = { enabled: true, telegram: { enabled: true, botToken: 'token', chatId: 'chat' } };
  delete process.env.OMC_EVENT_WATCH;
  delete process.env.OMC_SERVICE;
  delete process.env.OMC_WEBHOOK;
  delete process.env.OMC_NOTIFY;
});

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('omc event-watch command', () => {
  it('exits with code 1 and starts no child process when OMC_EVENT_WATCH is not 1', async () => {
    const spawnFn = vi.fn(() => process.pid);
    const code = await runEventWatch('start', baseOptions(), { spawn: spawnFn });
    expect(code).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(eventWatchDaemonFile())).toBe(false);
  });

  it('rejects a --gh value that is not owner/repo', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const code = await runEventWatch('status', baseOptions({ gh: 'not a slug' }));
    expect(code).toBe(1);
  });

  it('starts once: a second start reports the running daemon and spawns nothing', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const spawnFn = vi.fn(() => process.pid);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(eventWatchDaemonFile(), 'utf8')).pid).toBe(process.pid);
    rmSync(eventWatchDaemonFile(), { force: true });
  });

  it('stop sends SIGTERM to the recorded daemon and removes its record', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: () => child.pid as number })).toBe(0);
      const exited = once(child, 'exit');
      expect(await runEventWatch('stop', baseOptions())).toBe(0);
      await exited;
      expect(existsSync(eventWatchDaemonFile())).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });

  it('stop reports a SIGTERM the system refuses, and keeps the record of the watcher', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date().toISOString());
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (signal === 'SIGTERM') throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      return realKill(pid, signal);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('stop', baseOptions())).toBe(1);
      expect(errors).toHaveBeenCalledWith('kill EPERM');
      expect(JSON.parse(readFileSync(eventWatchDaemonFile(), 'utf8')).pid).toBe(child.pid);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      kill.mockRestore();
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a stop whose write fails after the watcher died does not block the start of the full watcher', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 2 * 60 * 60_000).toISOString());
    writeRuleRuns([startedRow('old', new Date(Date.now() - 90 * 60_000).toISOString())]);
    // The watcher is killed and its record removed, then the write of its stop fails; the process is gone by then.
    vi.mocked(stopBackground).mockImplementationOnce(() => {
      rmSync(eventWatchDaemonFile(), { force: true });
      throw new Error('event-watch has stopped (pid 1), but could not write the stop of rule run old');
    });
    vi.mocked(isProcessAlive).mockReturnValueOnce(false);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
      expect(errors).toHaveBeenCalledWith('event-watch has stopped (pid 1), but could not write the stop of rule run old');
      expect(spawnFn).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('status lists the websocket subscription states of the running daemon', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    expect(await runEventWatch('start', baseOptions(), { spawn: () => process.pid })).toBe(0);
    startUnsupportedSubscription('gate');
    expect(await statusLines()).toContain('  subscription gate: unsupported');
  });

  it('status exits 0 and lists no subscriptions when the state file is not valid JSON', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    expect(await runEventWatch('start', baseOptions(), { spawn: () => process.pid })).toBe(0);
    mkdirSync(dirname(subscriptionStateFile()), { recursive: true });
    writeFileSync(subscriptionStateFile(), '{ broken');
    expect((await statusLines()).some((line) => line.includes('subscription'))).toBe(false);
    startUnsupportedSubscription('gate');
    expect(await statusLines()).toContain('  subscription gate: unsupported');
  });

  it('a new daemon start drops the subscription states that an earlier run recorded', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    startUnsupportedSubscription('gate');
    expect(await runEventWatch('start', baseOptions(), { spawn: () => process.pid })).toBe(0);
    expect((await statusLines()).some((line) => line.includes('subscription gate'))).toBe(false);
  });

  it('status exits 0 when no daemon has been started', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    expect(await runEventWatch('status', baseOptions())).toBe(0);
  });

  it('refuses to start, before detaching, when no notification platform switch is set', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    delete process.env.OMC_TELEGRAM;
    const spawnFn = vi.fn(() => process.pid);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
    expect(existsSync(eventWatchDaemonFile())).toBe(false);
  });

  it('refuses to start when the platform switch is set but the config enables only a webhook', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    notificationConfig = { enabled: true, webhook: { enabled: true, url: 'https://example.invalid/hook' } };
    const spawnFn = vi.fn(() => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('no event-watch event reaches a notification platform'));
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses to start when OMC_NOTIFY=0 is inherited, since it suppresses every notification', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    process.env.OMC_NOTIFY = '0';
    const spawnFn = vi.fn(() => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('OMC_NOTIFY=0'));
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses to start, before detaching, when notifications are not enabled in the config', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    notificationConfig = null;
    const spawnFn = vi.fn(() => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('"enabled": true'));
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses to start, before detaching, when a --git path is not a repository', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const spawnFn = vi.fn(() => process.pid);
    expect(await runEventWatch('start', baseOptions({ git: [plain] }), { spawn: spawnFn })).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('refuses to start, before detaching, when gh is not logged in', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const spawnFn = vi.fn(() => process.pid);
    const checkGh = (): string => 'gh is not logged in: run gh auth login (--gh needs it)';
    expect(await runEventWatch('start', baseOptions({ gh: 'owner/app' }), { spawn: spawnFn, checkGh })).toBe(1);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('passes the gh check on a login token alone, so an unreachable GitHub does not stop the start', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const bin = join(root, 'bin');
    mkdirSync(bin);
    // Only `gh auth token` succeeds: it reads the token locally. `gh auth status` would also need the network.
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\n[ "$*" = "auth token" ]\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${path ?? ''}`;
    try {
      const spawnFn = vi.fn((_argv: string[]) => process.pid);
      expect(await runEventWatch('start', baseOptions({ gh: 'owner/app' }), { spawn: spawnFn })).toBe(0);
      expect(spawnFn).toHaveBeenCalledTimes(1);
    } finally {
      process.env.PATH = path;
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('hands the detached child exactly the options it was started with', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const options = baseOptions({ interval: '30', staleMin: '5', gh: 'owner/app', ghStatus: true });
    expect(await runEventWatch('start', options, { spawn: spawnFn, checkGh: () => undefined })).toBe(0);
    expect(spawnFn.mock.calls[0][0]).toEqual([
      process.argv[1] ?? '',
      'event-watch',
      '--foreground',
      '--git',
      resolve(repo),
      '--interval',
      '30',
      '--stale-min',
      '5',
      '--gh',
      'owner/app',
      '--gh-status',
    ]);
  });

  it('ignores a daemon record whose start identity no longer matches the live pid', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    mkdirSync(dirname(eventWatchDaemonFile()), { recursive: true });
    writeFileSync(
      eventWatchDaemonFile(),
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), processStartIdentity: 'reused-pid' }),
    );
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    rmSync(eventWatchDaemonFile(), { force: true });
  });

  it('a full watcher replaces a rules-only one: the rules-only process is stopped and the detached start is the only spawn', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date().toISOString());
    const exited = once(child, 'exit');
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
      await exited;
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(spawnFn.mock.calls[0][0]).not.toContain('--rules-only');
      expect(JSON.parse(readFileSync(eventWatchDaemonFile(), 'utf8')).rules).toBe('with-watch');
    } finally {
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('refuses to replace a rules-only watcher while its rule session runs: exit 1, no spawn, the watcher keeps running', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([startedRow('r1', new Date(Date.now() - 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('refuses to replace a rules-only watcher while a rule session is still copying its repository: exit 1, no spawn, the watcher keeps running', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([copyingRow('c1', new Date(Date.now() - 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('under the service, a refusal because a rule session runs exits with SERVICE_BUSY_EXIT and the watcher keeps running', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    process.env.OMC_SERVICE = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([startedRow('svc', new Date(Date.now() - 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(SERVICE_BUSY_EXIT);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('outside the service, the same refusal exits with 1', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([startedRow('manual', new Date(Date.now() - 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(spawnFn).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a rules-only watcher whose rule-runs file cannot be read is left running: exit 1, a message with the file and the reason, no spawn', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    // A directory where the runs file should be: reading it fails, so no session can be ruled out.
    mkdirSync(ruleRunsFile(), { recursive: true });
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining(`cannot read ${ruleRunsFile()}: `));
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('omc event-watch stop'));
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('under the service, an unreadable rule-runs file still exits with 1: only a running session is a wait', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    process.env.OMC_SERVICE = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    mkdirSync(ruleRunsFile(), { recursive: true });
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a rule session that an earlier watcher left open blocks the replacement while it is within the session limit', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([startedRow('old', new Date(Date.now() - 20 * 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.exitCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a rule session that an earlier watcher left open past the session limit does not block the replacement', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    const exited = once(child, 'exit');
    writeRuleRuns([startedRow('old', new Date(Date.now() - 62 * 60_000).toISOString())]);
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    try {
      expect(await runEventWatch('start', baseOptions(), { spawn: spawnFn })).toBe(0);
      await exited;
      expect(spawnFn).toHaveBeenCalledTimes(1);
    } finally {
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('the foreground run refuses to replace a rules-only watcher while its rule session runs', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date(Date.now() - 10 * 60_000).toISOString());
    writeRuleRuns([startedRow('r2', new Date(Date.now() - 60_000).toISOString())]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runEventWatch(undefined, baseOptions())).toBe(1);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining('A rule session is running'));
      expect(errors).not.toHaveBeenCalledWith('event-watch is already running');
      expect(child.exitCode).toBeNull();
    } finally {
      errors.mockRestore();
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a foreground watcher replaces a rules-only one and runs in this process until its signal handler stops it', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    const child = startRulesOnlyDaemon(new Date().toISOString());
    const exited = once(child, 'exit');
    const listenersBefore = new Set(process.listeners('SIGTERM'));
    const run = runEventWatch(undefined, baseOptions());
    try {
      await exited;
      // The watcher runs until a signal. Call only the listeners it added, so the test runner's own listeners stay out of it.
      await vi.waitFor(() => {
        expect(JSON.parse(readFileSync(eventWatchDaemonFile(), 'utf8')).rules).toBe('with-watch');
      });
      for (const listener of process.listeners('SIGTERM')) {
        if (!listenersBefore.has(listener)) listener('SIGTERM');
      }
      expect(await run).toBe(0);
      expect(existsSync(eventWatchDaemonFile())).toBe(false);
    } finally {
      child.kill('SIGKILL');
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });

  it('a rules-only start needs no git repository, no tmux and no notification: it runs with --rules-only and only gh is checked', async () => {
    process.env.OMC_EVENT_WATCH = '1';
    delete process.env.OMC_TELEGRAM;
    notificationConfig = null;
    const spawnFn = vi.fn((_argv: string[]) => process.pid);
    try {
      expect(await runEventWatch('start', baseOptions({ git: [], rulesOnly: true }), { spawn: spawnFn, checkGh: () => undefined })).toBe(0);
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(spawnFn.mock.calls[0][0]).toContain('--rules-only');
      expect(spawnFn.mock.calls[0][0]).not.toContain('--git');
    } finally {
      rmSync(eventWatchDaemonFile(), { force: true });
    }
  });
});
