import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withProcessIdentityFileLock, withProcessIdentityFileLockSync } from '../process-identity-lock.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';

const race = vi.hoisted(() => ({ lockPath: null as string | null }));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      const [path] = args;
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
  rmSync(cwd, { recursive: true, force: true });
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
});
