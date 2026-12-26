import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withProcessIdentityFileLock, withProcessIdentityFileLockSync } from '../process-identity-lock.js';
import { currentProcessStartIdentity, PROCESS_START_PROBE_TIMEOUT_MS } from '../team-owner-epoch.js';

const processProbe = vi.hoisted(() => ({
  hang: false,
  timeouts: [] as Array<number | undefined>,
  deadTimeouts: [] as Array<number | undefined>,
}));

// Stands in for a PowerShell start probe that never answers: the child outlives any timeout it is not given.
const hangingPowerShell = ((_file: string, _args: readonly string[], options: ExecFileSyncOptions) =>
  execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], options)) as unknown as typeof execFileSync;

vi.mock('../team-owner-epoch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../team-owner-epoch.js')>();
  return {
    ...actual,
    isProcessIdentityDead: (...args: Parameters<typeof actual.isProcessIdentityDead>) => {
      processProbe.deadTimeouts.push(args[1]);
      return actual.isProcessIdentityDead(...args);
    },
    currentProcessStartIdentity: (pid?: number, timeoutMs?: number) => {
      if (!processProbe.hang) return actual.currentProcessStartIdentity(pid, timeoutMs);
      processProbe.timeouts.push(timeoutMs);
      return actual.processStartIdentityForPlatform(pid ?? process.pid, 'win32', hangingPowerShell, timeoutMs);
    },
  };
});

const race = vi.hoisted(() => ({
  lockPath: null as string | null,
  failUnlinkPath: null as string | null,
  swapReclaimOnRead: null as { path: string; bytes: string } | null,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
      const [path] = args;
      const swap = race.swapReclaimOnRead;
      if (swap !== null && path === swap.path) {
        race.swapReclaimOnRead = null;
        // A concurrent reclaimer replaces the dead .reclaim record right after our read.
        const dead = actual.readFileSync(...args);
        actual.unlinkSync(swap.path);
        actual.writeFileSync(swap.path, swap.bytes);
        return dead;
      }
      return actual.readFileSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      const [path] = args;
      if (race.failUnlinkPath !== null && path === race.failUnlinkPath) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      if (race.lockPath !== null && path === race.lockPath) {
        race.lockPath = null;
        // A concurrent contender removes the dead lock just before our unlink runs.
        actual.unlinkSync(path);
      }
      return actual.unlinkSync(...args);
    },
  };
});

let cwd: string;
const deadProcessStart = process.platform === 'darwin' ? 'darwin:1:0' : process.platform === 'win32' ? 'win32:1' : 'linux:1';

function deadRecord(nonce: string): string {
  return JSON.stringify({ schema_version: 1, pid: 2_147_483_647, process_started_at: deadProcessStart,
    nonce, created_at: '2000-01-01T00:00:00.000Z' });
}

function liveRecord(nonce: string): string {
  return JSON.stringify({ schema_version: 1, pid: process.pid, process_started_at: currentProcessStartIdentity(),
    nonce, created_at: new Date().toISOString() });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'omc-process-identity-lock-'));
});

afterEach(() => {
  race.lockPath = null;
  race.failUnlinkPath = null;
  race.swapReclaimOnRead = null;
  processProbe.hang = false;
  processProbe.timeouts.length = 0;
  processProbe.deadTimeouts.length = 0;
  rmSync(cwd, { recursive: true, force: true });
});

describe('process identity file lock probe bound', () => {
  it('a start read that never answers leaves a lock it could take over untouched', async () => {
    const lockPath = join(cwd, 'hung-probe.lock');
    writeFileSync(lockPath, deadRecord('dead-lock'));
    const bytes = readFileSync(lockPath, 'utf8');
    const effect = vi.fn(() => 'ran');

    processProbe.hang = true;
    const started = Date.now();
    await expect(withProcessIdentityFileLock(lockPath, effect, 200, PROCESS_START_PROBE_TIMEOUT_MS))
      .rejects.toThrow('process_start_identity_unavailable');

    expect(Date.now() - started).toBeLessThan(10_000);
    expect(processProbe.timeouts).toEqual([PROCESS_START_PROBE_TIMEOUT_MS]);
    expect(effect).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, 'utf8')).toBe(bytes);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('a live owner is never taken over: the waiter probes it within the bound, times out, and leaves the lock untouched', async () => {
    const lockPath = join(cwd, 'live-owner.lock');
    writeFileSync(lockPath, liveRecord('live-owner'));
    const bytes = readFileSync(lockPath, 'utf8');
    const effect = vi.fn(() => 'ran');

    await expect(withProcessIdentityFileLock(lockPath, effect, 200, PROCESS_START_PROBE_TIMEOUT_MS))
      .rejects.toThrow('process_identity_lock_timeout');

    expect(processProbe.deadTimeouts.length).toBeGreaterThan(0);
    expect(processProbe.deadTimeouts.every(timeout => timeout === PROCESS_START_PROBE_TIMEOUT_MS)).toBe(true);
    expect(effect).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, 'utf8')).toBe(bytes);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });
});

describe('process identity file lock reclaim', () => {
  it('sync variant reclaims a dead .reclaim record left by a crashed reclaimer', () => {
    const lockPath = join(cwd, 'sync-dead-reclaim.lock');
    writeFileSync(lockPath, deadRecord('dead-lock'));
    writeFileSync(`${lockPath}.reclaim`, deadRecord('dead-reclaim'));

    expect(withProcessIdentityFileLockSync(lockPath, () => 'ok')).toBe('ok');
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('sync variant does not reclaim a dead lock while a live .reclaim record holds it', () => {
    const lockPath = join(cwd, 'sync-live-reclaim.lock');
    const lockBytes = deadRecord('dead-lock');
    const reclaimBytes = liveRecord('live-reclaim');
    writeFileSync(lockPath, lockBytes);
    writeFileSync(`${lockPath}.reclaim`, reclaimBytes);
    const effect = vi.fn(() => 'ok');

    expect(() => withProcessIdentityFileLockSync(lockPath, effect)).toThrow('process_identity_lock_busy');
    expect(effect).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBytes);
    expect(readFileSync(`${lockPath}.reclaim`, 'utf8')).toBe(reclaimBytes);
  });

  it('sync variant does not unlink a .reclaim record that a concurrent reclaimer replaced after our read', () => {
    const lockPath = join(cwd, 'sync-swapped-reclaim.lock');
    const lockBytes = deadRecord('dead-lock');
    const liveReclaimBytes = liveRecord('live-reclaim');
    writeFileSync(lockPath, lockBytes);
    writeFileSync(`${lockPath}.reclaim`, deadRecord('dead-reclaim'));
    race.swapReclaimOnRead = { path: `${lockPath}.reclaim`, bytes: liveReclaimBytes };
    const effect = vi.fn(() => 'ok');

    expect(() => withProcessIdentityFileLockSync(lockPath, effect)).toThrow('process_identity_lock_busy');
    expect(effect).not.toHaveBeenCalled();
    expect(readFileSync(lockPath, 'utf8')).toBe(lockBytes);
    expect(readFileSync(`${lockPath}.reclaim`, 'utf8')).toBe(liveReclaimBytes);
  });

  it('sync variant releases its own .reclaim record when unlinking the dead lock fails', () => {
    const lockPath = join(cwd, 'sync-unlink-fails.lock');
    writeFileSync(lockPath, deadRecord('dead-lock'));
    race.failUnlinkPath = lockPath;
    const effect = vi.fn(() => 'ok');

    expect(() => withProcessIdentityFileLockSync(lockPath, effect)).toThrow('EPERM');
    expect(effect).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('async variant acquires after losing the dead lock to a concurrent remover, without leaking its own .reclaim record', async () => {
    const lockPath = join(cwd, 'async-enoent.lock');
    writeFileSync(lockPath, deadRecord('dead-lock'));
    race.lockPath = lockPath;
    const effect = vi.fn(() => 'ok');

    await expect(withProcessIdentityFileLock(lockPath, effect, 200)).resolves.toBe('ok');
    expect(effect).toHaveBeenCalledTimes(1);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });

  it('async variant releases its own .reclaim record when unlinking the dead lock fails', async () => {
    const lockPath = join(cwd, 'async-unlink-fails.lock');
    writeFileSync(lockPath, deadRecord('dead-lock'));
    race.failUnlinkPath = lockPath;
    const effect = vi.fn(() => 'ok');

    await expect(withProcessIdentityFileLock(lockPath, effect, 200)).rejects.toThrow('EPERM');
    expect(effect).not.toHaveBeenCalled();
    expect(existsSync(lockPath)).toBe(true);
    expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
  });
});
