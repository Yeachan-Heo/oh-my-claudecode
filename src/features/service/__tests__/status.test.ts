import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../../../team/team-owner-epoch.js';
import { serviceInstalled, serviceOwns, serviceStatePath, serviceStatus, servicesDir } from '../status.js';
import { taskInstalled } from '../windows-task.js';

vi.mock('../windows-task.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../windows-task.js')>()),
  taskInstalled: vi.fn(() => false),
}));

const ENV_KEYS = ['HOME', 'USERPROFILE', 'OMC_STATE_DIR'] as const;
const MINUTE_MS = 60_000;

let home: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-svc-status-')));
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_STATE_DIR = join(home, 'state');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

/** A pid of a process that has already exited. */
function deadPid(): number {
  const pid = spawnSync(process.execPath, ['-e', '']).pid;
  if (pid === undefined) throw new Error('spawnSync returned no pid');
  return pid;
}

/** The start identity of this test process, which is alive for the whole test. */
function aliveIdentity(): string {
  const identity = currentProcessStartIdentity(process.pid, PROCESS_START_PROBE_TIMEOUT_MS);
  if (identity === null) throw new Error('no start identity for the test process');
  return identity;
}

function serviceState(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    pid: null,
    start_identity: null,
    started_at: null,
    version: null,
    failures: [],
    last_exit: null,
    last_exit_at: null,
    stopped_at: null,
    gave_up_at: null,
    reason: null,
    ...overrides,
  };
}

function writeState(name: string, content: string | Record<string, unknown>): void {
  const path = serviceStatePath(name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
}

function unitPath(name: string): string {
  return process.platform === 'darwin'
    ? join(home, 'Library', 'LaunchAgents', `com.oh-my-claudecode.${name}.plist`)
    : join(home, '.config', 'systemd', 'user', `omc-${name}.service`);
}

function installUnit(name: string, marked = true): void {
  const path = unitPath(name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, marked ? '# Installed by omc service\n[Unit]\n' : '[Unit]\n');
}

const isoAgo = (ms: number): string => new Date(Date.now() - ms).toISOString();

describe('serviceOwns', () => {
  it('owns the daemon while the recorded program start is alive', () => {
    writeState('reply-listener', serviceState({ pid: process.pid, start_identity: aliveIdentity(), started_at: isoAgo(0) }));
    expect(serviceOwns('reply-listener')).toBe(true);
  });

  it('does not own the daemon when the pid now belongs to another start', () => {
    writeState('reply-listener', serviceState({ pid: process.pid, start_identity: 'another-incarnation', started_at: isoAgo(0) }));
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('owns the daemon for a minute after a program exit, between a code 75 exit and the next child', () => {
    writeState('reply-listener', serviceState({
      pid: deadPid(), start_identity: 'exited-child', last_exit: 75, last_exit_at: isoAgo(5_000),
    }));
    expect(serviceOwns('reply-listener')).toBe(true);
  });

  it('does not own the daemon when the last exit is older than a minute', () => {
    writeState('reply-listener', serviceState({
      pid: deadPid(), start_identity: 'exited-child', last_exit: 1, last_exit_at: isoAgo(MINUTE_MS + 1_000),
    }));
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('does not own the daemon once the service has given up, even with a live child', () => {
    writeState('reply-listener', serviceState({
      pid: process.pid, start_identity: aliveIdentity(), gave_up_at: isoAgo(0), reason: 'six failures',
    }));
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('does not own the daemon once the service was stopped', () => {
    writeState('reply-listener', serviceState({
      pid: process.pid, start_identity: aliveIdentity(), stopped_at: isoAgo(0),
    }));
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('does not own the daemon when there is no record', () => {
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('does not own the daemon when the record cannot be read', () => {
    writeState('reply-listener', '{"pid": 1, "start_identity": ');
    expect(serviceOwns('reply-listener')).toBe(false);
  });

  it('does not own the daemon when the record is not a JSON object', () => {
    writeState('reply-listener', '[1, 2, 3]');
    expect(serviceOwns('reply-listener')).toBe(false);
  });
});

describe('service location', () => {
  it('keeps the service records in <home>/.omc/services, whatever OMC_STATE_DIR says', () => {
    expect(servicesDir()).toBe(join(home, '.omc', 'services'));
    expect(serviceStatePath('wait')).toBe(join(home, '.omc', 'services', 'wait.json'));
  });

  it('reads a record kept in <home>/.omc/services while OMC_STATE_DIR points elsewhere', () => {
    const path = join(home, '.omc', 'services', 'reply-listener.json');
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(serviceState({ pid: process.pid, start_identity: aliveIdentity(), started_at: isoAgo(0) })));
    expect(serviceOwns('reply-listener')).toBe(true);
  });

  it('shows the log file next to the records on Windows', () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.mocked(taskInstalled).mockReturnValue(true);
    try {
      expect(serviceStatus('reply-listener').log).toBe(join(home, '.omc', 'services', 'reply-listener.log'));
    } finally {
      Object.defineProperty(process, 'platform', platform);
      vi.mocked(taskInstalled).mockReturnValue(false);
    }
  });
});

describe('serviceInstalled', () => {
  it.skipIf(process.platform === 'win32')('recognises a unit that carries the OMC marker', () => {
    installUnit('reply-listener');
    expect(serviceInstalled('reply-listener')).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('does not take a unit without the OMC marker', () => {
    installUnit('reply-listener', false);
    expect(serviceInstalled('reply-listener')).toBe(false);
  });

  it('is false when there is no unit file', () => {
    expect(serviceInstalled('reply-listener')).toBe(false);
  });
});

describe('serviceStatus', () => {
  it.skipIf(process.platform === 'win32')('is not installed without a unit file', () => {
    expect(serviceStatus('wait')).toMatchObject({ state: 'not installed', reason: expect.any(String), log: null });
  });

  it.skipIf(process.platform === 'win32')('is running while the recorded program start is alive', () => {
    installUnit('wait');
    writeState('wait', serviceState({ pid: process.pid, start_identity: aliveIdentity(), started_at: isoAgo(0) }));
    expect(serviceStatus('wait')).toMatchObject({ state: 'running', reason: null });
  });

  it.skipIf(process.platform === 'win32')('shows the last exit code and the log command when the program is not running', () => {
    installUnit('wait');
    writeState('wait', serviceState({ pid: deadPid(), start_identity: 'exited-child', last_exit: 1, last_exit_at: isoAgo(MINUTE_MS * 5) }));
    const status = serviceStatus('wait');
    expect(status.state).toBe('exited');
    expect(status.reason).toContain('last exit code 1');
    expect(status.log).toContain('wait');
  });

  it.skipIf(process.platform === 'win32')('is exited when the program was stopped by a signal, with no exit code', () => {
    installUnit('wait');
    writeState('wait', serviceState({ pid: deadPid(), start_identity: 'exited-child', last_exit: null, last_exit_at: isoAgo(MINUTE_MS * 5) }));
    expect(serviceStatus('wait')).toMatchObject({ state: 'exited', reason: expect.stringContaining('stopped by a signal') });
  });

  it.skipIf(process.platform === 'win32')('is unknown when neither an exit code nor an exit time is recorded', () => {
    installUnit('wait');
    writeState('wait', serviceState({ pid: deadPid(), start_identity: 'exited-child' }));
    expect(serviceStatus('wait')).toMatchObject({ state: 'unknown', reason: 'no exit recorded' });
  });

  it.skipIf(process.platform === 'win32')('reports recover as done after a clean exit', () => {
    installUnit('recover');
    writeState('recover', serviceState({ pid: deadPid(), start_identity: 'exited-child', last_exit: 0, last_exit_at: isoAgo(MINUTE_MS * 5) }));
    expect(serviceStatus('recover')).toMatchObject({ state: 'done', reason: null });
  });

  it.skipIf(process.platform === 'win32')('reports a given-up service with its reason', () => {
    installUnit('wait');
    writeState('wait', serviceState({ pid: deadPid(), start_identity: 'exited-child', last_exit: 1, gave_up_at: isoAgo(0), reason: 'six failures in 15 minutes' }));
    expect(serviceStatus('wait')).toMatchObject({ state: 'gave up', reason: 'six failures in 15 minutes' });
  });

  it.skipIf(process.platform === 'win32')('is unknown when the record cannot be read', () => {
    installUnit('wait');
    writeState('wait', '{not json');
    expect(serviceStatus('wait')).toMatchObject({ state: 'unknown' });
  });

  it.skipIf(process.platform === 'win32')('is unknown when the unit is installed but no start was recorded', () => {
    installUnit('wait');
    expect(serviceStatus('wait')).toMatchObject({ state: 'unknown' });
  });
});
