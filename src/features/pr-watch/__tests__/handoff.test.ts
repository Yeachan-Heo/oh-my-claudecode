/**
 * Handoff of the PR watch daemon to newer installed code (OMC_DAEMON_HANDOFF=1). The successor is a real node process
 * whose daemon module is a stand-in at a fake package root; the checks and the spawn of the handoff run for real.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { announceDaemonCode, nextDaemonCode, RUNNING_VERSION } from '../../../lib/daemon-code.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { handOffToNewerCode, processStartToken, prWatchDaemonStatus, runDaemonLoop, stopPrWatchDaemon } from '../daemon.js';
import { addWatch, mutateRecord, prWatchRoot, readRecord, type PrKey } from '../store.js';
import type { PrWatchEvent } from '../transitions.js';

// Makes the next `failures` writes of a pid file throw, and records the pid each failed write was asked to store.
const pidWrites = vi.hoisted(() => ({ failures: 0, requested: [] as number[] }));
vi.mock('../../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      const [filePath, content] = args;
      if (filePath.endsWith('daemon.pid') && pidWrites.failures > 0) {
        pidWrites.failures -= 1;
        pidWrites.requested.push((JSON.parse(String(content)) as { pid: number }).pid);
        throw new Error('pid record write failed');
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

const TEST_MS = 30_000;
const KEY: PrKey = { host: 'github.com', owner: 'acme', repo: 'app', number: 12 };
const EVENT: PrWatchEvent = { kind: 'ci_failure', key: 'ci-1', summary: 'build failed on PR 12' };
// A successor that keeps running until it is stopped.
const RUNS = 'export function runDaemonProcess() { setInterval(() => {}, 1000); }\n';
// A successor that loads and then throws when it starts.
const FAILS = "export function runDaemonProcess() { throw new Error('broken successor'); }\n";

interface PidRecord {
  pid: number;
  startToken: string;
  version?: string;
  // Written by every start and handoff; 2 is START_TOKEN_FORMAT in daemon.ts.
  tokenFormat: number;
}

describe('pr-watch daemon handoff to newer installed code', () => {
  const saved = { OMC_HOME: process.env.OMC_HOME, OMC_DAEMON_HANDOFF: process.env.OMC_DAEMON_HANDOFF };
  let home: string;
  let root: string;
  let successors: number[] = [];

  function newerRoot(version: string, daemonSource: string): string {
    const dir = join(home, `omc-${version}`);
    mkdirSync(join(dir, 'dist', 'features', 'pr-watch'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'oh-my-claudecode', version, type: 'module' }));
    writeFileSync(join(dir, 'dist', 'features', 'pr-watch', 'daemon.js'), daemonSource);
    return dir;
  }

  // The record the start path writes for this process while OMC_DAEMON_HANDOFF=1.
  function ownRecord(): PidRecord {
    return { pid: process.pid, startToken: processStartToken(process.pid) ?? '', version: RUNNING_VERSION, tokenFormat: 2 };
  }

  function readPidFile(): PidRecord {
    return JSON.parse(readFileSync(join(root, 'daemon.pid'), 'utf8')) as PidRecord;
  }

  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** Waits until the pid is gone, so a successor killed by the handoff is seen as stopped. */
  async function waitForExit(pid: number): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (isAlive(pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  function stopSuccessors(): void {
    for (const pid of successors) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    successors = [];
  }

  beforeEach(() => {
    // realpath: the daemon compares paths it reads back, and a symlinked tmp root (macOS) would differ from them.
    home = realpathSync(mkdtempSync(join(tmpdir(), 'pr-watch-handoff-')));
    process.env.OMC_HOME = home;
    process.env.OMC_DAEMON_HANDOFF = '1';
    pidWrites.failures = 0;
    pidWrites.requested.length = 0;
    root = prWatchRoot();
    addWatch({ ...KEY, url: 'https://github.com/acme/app/pull/12', cwd: home, nowMs: 1 }, root);
    mutateRecord(KEY, (record) => { record.pending.push(EVENT); }, root);
    writeFileSync(join(root, 'daemon.pid'), JSON.stringify(ownRecord()));
  });

  afterEach(() => {
    stopSuccessors();
    // The successor's working directory is home: on Windows its exit can lag the kill, so removal retries while it is held.
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (saved.OMC_HOME === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = saved.OMC_HOME;
    if (saved.OMC_DAEMON_HANDOFF === undefined) delete process.env.OMC_DAEMON_HANDOFF;
    else process.env.OMC_DAEMON_HANDOFF = saved.OMC_DAEMON_HANDOFF;
  });

  it('moves the watch: the record names the successor pid and its version, and pending events stay', async () => {
    expect(announceDaemonCode(newerRoot('999.0.1', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    // The loop returns once the successor is up: this process then stops.
    await expect(runDaemonLoop(root, process.env)).resolves.toBeUndefined();

    const record = readPidFile();
    successors.push(record.pid);
    expect(record.pid).not.toBe(process.pid);
    expect(record.version).toBe('999.0.1');
    expect(prWatchDaemonStatus(root)).toEqual({ running: true, pid: record.pid });
    expect(readRecord(KEY, root)?.pending).toEqual([EVENT]);
  }, TEST_MS);

  it('a successor that fails leaves this process with its own record, and the version is not taken again for now', async () => {
    expect(announceDaemonCode(newerRoot('999.0.2', FAILS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');

    await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);

    expect(readPidFile()).toEqual(ownRecord());
    expect(prWatchDaemonStatus(root)).toEqual({ running: true, pid: process.pid });
    expect(readRecord(KEY, root)?.pending).toEqual([EVENT]);
    expect(nextDaemonCode()).toBeNull();
    expect(readFileSync(join(root, 'daemon.log'), 'utf8')).toContain('"event":"handoff_failed"');
  }, TEST_MS);

  it('a successor whose pid record cannot be written is stopped: this process keeps the watch and the version is not taken again', async () => {
    expect(announceDaemonCode(newerRoot('999.0.4', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    pidWrites.failures = 1;

    await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);

    const [successor] = pidWrites.requested;
    if (successor === undefined) throw new Error('the successor record was not written');
    successors.push(successor);
    await waitForExit(successor);
    expect(isAlive(successor)).toBe(false);
    expect(readPidFile()).toEqual(ownRecord());
    expect(prWatchDaemonStatus(root)).toEqual({ running: true, pid: process.pid });
    expect(readRecord(KEY, root)?.pending).toEqual([EVENT]);
    expect(nextDaemonCode()).toBeNull();
    expect(readFileSync(join(root, 'daemon.log'), 'utf8')).toContain('"error":"pid record write failed"');
  }, TEST_MS);

  it('when this process cannot get its own record back, it exits rather than run on without one', async () => {
    expect(announceDaemonCode(newerRoot('999.0.5', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    // The first write (the successor's record) and the write that restores this process's record both fail.
    pidWrites.failures = 2;
    // process.exit skips the finally that releases the start lock, so the lock must be gone by the time the exit is called.
    let lockHeldAtExit: boolean | undefined;
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      lockHeldAtExit = existsSync(join(root, 'daemon.lock'));
      return undefined as never;
    });

    try {
      await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);
      expect(exit).toHaveBeenCalledWith(1);
      expect(lockHeldAtExit).toBe(false);
    } finally {
      exit.mockRestore();
    }

    const [successor] = pidWrites.requested;
    if (successor === undefined) throw new Error('the successor record was not written');
    successors.push(successor);
    await waitForExit(successor);
    expect(isAlive(successor)).toBe(false);
    expect(readFileSync(join(root, 'daemon.log'), 'utf8')).toContain('"event":"own_record_restore_failed"');
  }, TEST_MS);

  it('without OMC_DAEMON_HANDOFF=1 nothing moves: no successor starts and the record stays as it was', async () => {
    expect(announceDaemonCode(newerRoot('999.0.3', RUNS), { OMC_DAEMON_HANDOFF: '1' })).toBe('written');
    delete process.env.OMC_DAEMON_HANDOFF;
    const before = readFileSync(join(root, 'daemon.pid'), 'utf8');

    await expect(handOffToNewerCode(root, process.env)).resolves.toBe(false);

    expect(readFileSync(join(root, 'daemon.pid'), 'utf8')).toBe(before);
    expect(existsSync(join(root, 'daemon.log'))).toBe(false);
  }, TEST_MS);

  it('stop is refused while a handoff holds the start lock, and stops the daemon once the lock is released', () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const pid = child.pid;
    if (pid === undefined) throw new Error('stand-in daemon did not start');
    successors.push(pid);
    writeFileSync(join(root, 'daemon.pid'), JSON.stringify({ pid, startToken: processStartToken(pid) ?? '', tokenFormat: 2 }));

    const lock = acquireFileLockSync(join(root, 'daemon.lock'));
    if (!lock) throw new Error('start lock not acquired');
    try {
      expect(stopPrWatchDaemon(root).success).toBe(false);
      expect(isAlive(pid)).toBe(true);
      expect(readPidFile().pid).toBe(pid);
    } finally {
      releaseFileLockSync(lock);
    }

    expect(stopPrWatchDaemon(root)).toMatchObject({ success: true, pid });
    expect(existsSync(join(root, 'daemon.pid'))).toBe(false);
  }, TEST_MS);
});
