/**
 * Tests for the rate-limit daemon PID file start identity: a PID is trusted as
 * the daemon only while the process still has the recorded start identity.
 * Only children spawned by these tests are ever signalled.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ChildProcess } from 'child_process';
import {
  isDaemonRunning,
  startDaemon,
  stopDaemon,
} from '../../features/rate-limit-wait/daemon.js';
import { getProcessStartIdentitySync } from '../../platform/index.js';
import type { DaemonConfig } from '../../features/rate-limit-wait/types.js';

const { mockSpawn, identityOverride, atomicWriteOverride } = vi.hoisted(() => ({
  mockSpawn: vi.fn(),
  identityOverride: { read: null as ((pid: number) => string | null) | null },
  atomicWriteOverride: { fail: false },
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: mockSpawn };
});

vi.mock('../../platform/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/index.js')>();
  return {
    ...actual,
    getProcessStartIdentitySync: (pid: number) =>
      identityOverride.read ? identityOverride.read(pid) : actual.getProcessStartIdentitySync(pid),
  };
});

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (atomicWriteOverride.fail) throw new Error('simulated atomic replace failure');
      actual.atomicWriteFileSync(...args);
    },
  };
});

const { spawn: realSpawn } = await vi.importActual<typeof import('child_process')>('child_process');

const children: ChildProcess[] = [];

/** Spawns a child owned by this test; it is the only kind of process these tests may signal. */
function startSleeper(): { child: ChildProcess; pid: number } {
  const child = realSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
  children.push(child);
  if (child.pid === undefined) throw new Error('test child did not spawn');
  return { child, pid: child.pid };
}

function waitForExit(child: ChildProcess): Promise<NodeJS.Signals | number | null> {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code)));
}

const originalEnv = { ...process.env };
let testDir: string;
let pidFile: string;
let cfg: DaemonConfig;

beforeEach(() => {
  testDir = join(tmpdir(), `omc-daemon-pid-identity-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testDir, { recursive: true });
  pidFile = join(testDir, 'daemon.pid');
  cfg = {
    stateFilePath: join(testDir, 'state.json'),
    pidFilePath: pidFile,
    logFilePath: join(testDir, 'daemon.log'),
    pollIntervalMs: 1000,
  };
  // Keep usage-profile lookups inside the test directory (as daemon.test.ts does).
  process.env.HOME = testDir;
  process.env.USERPROFILE = testDir;
  process.env.CLAUDE_CONFIG_DIR = join(testDir, '.claude');
  process.env.OMC_STATE_DIR = join(testDir, 'state');
  mockSpawn.mockReset();
});

afterEach(() => {
  identityOverride.read = null;
  atomicWriteOverride.fail = false;
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  process.env = { ...originalEnv };
  rmSync(testDir, { recursive: true, force: true });
});

describe('daemon PID file start identity', () => {
  it.skipIf(process.platform === 'win32')('stopDaemon signals the recorded process when its start identity matches', async () => {
    const { child, pid } = startSleeper();
    writeFileSync(pidFile, `${pid}\n${getProcessStartIdentitySync(pid)}`);
    const exited = waitForExit(child);

    expect(stopDaemon(cfg).message).toBe(`Daemon stopped (PID ${pid})`);
    expect(await exited).toBe('SIGTERM');
    expect(existsSync(pidFile)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('writes the stop request for the PID before it signals that PID', () => {
    const { pid } = startSleeper();
    writeFileSync(pidFile, `${pid}\n${getProcessStartIdentitySync(pid)}`);
    let requestAtSignal: string | null = null;
    const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid && signal === 'SIGTERM') requestAtSignal = readFileSync(`${pidFile}.stop`, 'utf-8');
      return true;
    });
    try {
      expect(stopDaemon(cfg).success).toBe(true);
    } finally {
      kill.mockRestore();
    }

    expect(requestAtSignal).toBe(String(pid));
  });

  it('sends no signal and clears the file when the recorded identity differs', async () => {
    const { child, pid } = startSleeper();
    writeFileSync(pidFile, `${pid}\nidentity-of-another-process`);
    const kill = vi.spyOn(process, 'kill');
    try {
      expect(isDaemonRunning(cfg)).toBe(false);
      expect(stopDaemon(cfg)).toMatchObject({
        success: true,
        message: 'Daemon was not running (cleaned up stale PID file)',
      });
      expect(kill).not.toHaveBeenCalledWith(pid, 'SIGTERM');
    } finally {
      kill.mockRestore();
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(existsSync(pidFile)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps a PID-only file from before identities were recorded working', async () => {
    const { child, pid } = startSleeper();
    writeFileSync(pidFile, String(pid));
    expect(isDaemonRunning(cfg)).toBe(true);

    const exited = waitForExit(child);
    expect(stopDaemon(cfg).message).toBe(`Daemon stopped (PID ${pid})`);
    expect(await exited).toBe('SIGTERM');
  });

  it.skipIf(process.platform === 'win32')('falls back to the PID alone when the current identity cannot be read', async () => {
    const { child, pid } = startSleeper();
    writeFileSync(pidFile, `${pid}\nrecorded-identity`);
    identityOverride.read = () => null;
    expect(isDaemonRunning(cfg)).toBe(true);

    const exited = waitForExit(child);
    expect(stopDaemon(cfg).message).toBe(`Daemon stopped (PID ${pid})`);
    expect(await exited).toBe('SIGTERM');
  });
});

describe('startDaemon writes the PID file with the start identity', () => {
  it('records the identity on the second line when it can be read', () => {
    const { pid } = startSleeper();
    mockSpawn.mockReturnValue({ pid, unref: vi.fn(), on: vi.fn() });

    expect(startDaemon(cfg).success).toBe(true);
    expect(readFileSync(pidFile, 'utf-8')).toBe(`${pid}\n${getProcessStartIdentitySync(pid)}`);
  });

  it('writes only the PID when the identity cannot be read', () => {
    const { pid } = startSleeper();
    mockSpawn.mockReturnValue({ pid, unref: vi.fn(), on: vi.fn() });
    identityOverride.read = () => null;

    expect(startDaemon(cfg).success).toBe(true);
    expect(readFileSync(pidFile, 'utf-8')).toBe(String(pid));
  });

  it('starts and keeps the PID-only record when the atomic identity write fails', () => {
    const { pid } = startSleeper();
    mockSpawn.mockReturnValue({ pid, unref: vi.fn(), on: vi.fn() });
    atomicWriteOverride.fail = true;

    expect(startDaemon(cfg).success).toBe(true);
    expect(readFileSync(pidFile, 'utf-8')).toBe(String(pid));
    expect(isDaemonRunning(cfg)).toBe(true);
    expect(readFileSync(join(testDir, 'daemon.log'), 'utf-8')).toContain(
      `Could not record the start identity of PID ${pid}: simulated atomic replace failure`,
    );
  });
});
