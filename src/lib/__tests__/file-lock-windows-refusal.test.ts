// Windows refuses to open a lock file for a moment while the lock of another process is being deleted.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refusals = vi.hoisted(() => ({ left: 0, code: 'EPERM', opens: 0 }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (!String(args[0]).endsWith('.lock')) return actual.openSync(...args);
      refusals.opens += 1;
      if (refusals.left > 0) {
        refusals.left -= 1;
        throw Object.assign(new Error(`${refusals.code}: operation not permitted, open '${String(args[0])}'`), { code: refusals.code });
      }
      return actual.openSync(...args);
    },
  };
});

import { acquireFileLock, acquireFileLockSync, releaseFileLockSync, type FileLockOptions } from '../file-lock.js';

describe('a lock file that Windows refuses to open', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const setPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });
  let dir: string;
  let lockPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-lock-refusal-'));
    lockPath = join(dir, 'store.lock');
    Object.assign(refusals, { left: 0, code: 'EPERM', opens: 0 });
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    rmSync(dir, { recursive: true, force: true });
  });

  const variants: Array<[string, (opts?: FileLockOptions) => Promise<ReturnType<typeof acquireFileLockSync>>]> = [
    ['acquireFileLockSync', async (opts) => acquireFileLockSync(lockPath, opts)],
    ['acquireFileLock', (opts) => acquireFileLock(lockPath, opts)],
  ];

  describe.each(variants)('%s', (_name, acquire) => {
    it.each(['EPERM', 'EACCES'])('tries again after %s and takes the lock', async (code) => {
      setPlatform('win32');
      Object.assign(refusals, { left: 2, code });
      const handle = await acquire({ timeoutMs: 5_000, retryDelayMs: 5 });
      expect(handle).not.toBeNull();
      expect(refusals.opens).toBe(3);
      expect(existsSync(lockPath)).toBe(true);
      releaseFileLockSync(handle!);
    });

    it('names the refusal when it lasts for the whole time', async () => {
      setPlatform('win32');
      refusals.left = Infinity;
      await expect(acquire({ timeoutMs: 60, retryDelayMs: 5 })).rejects.toThrow('EPERM');
      expect(refusals.opens).toBeGreaterThan(1);
    });

    it.each([
      ['on another system', 'linux', 5_000],
      ['without time to wait', 'win32', 0],
    ])('throws at once %s', async (_case, name, timeoutMs) => {
      setPlatform(name);
      refusals.left = 1;
      await expect(acquire({ timeoutMs, retryDelayMs: 5 })).rejects.toThrow('EPERM');
      expect(refusals.opens).toBe(1);
    });
  });
});
