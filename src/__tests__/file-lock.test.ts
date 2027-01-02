import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) };
});
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return { ...actual, openSync: vi.fn(actual.openSync), unlinkSync: vi.fn(actual.unlinkSync), renameSync: vi.fn(actual.renameSync), linkSync: vi.fn(actual.linkSync) };
});
import { execFileSync, spawn } from 'child_process';
import * as childProcess from 'child_process';
import { mkdirSync, rmSync, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync, utimesSync } from 'fs';
import * as fsModule from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getProcessStartIdentitySync } from '../platform/index.js';
import * as platform from '../platform/index.js';
import {
  acquireFileLockSync,
  releaseFileLockSync,
  withFileLockSync,
  acquireFileLock,
  releaseFileLock,
  withFileLock,
  lockPathFor,
} from '../lib/file-lock.js';

// PID namespace this process records in lock payloads on Linux (undefined elsewhere, where no namespace is recorded).
const ownPidNs = process.platform === 'linux' ? readlinkSync('/proc/self/ns/pid') : undefined;

describe('file-lock', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = join(
      realpathSync.native(tmpdir()),
      `file-lock-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('lockPathFor', () => {
    it('should append .lock to the file path', () => {
      expect(lockPathFor('/path/to/file.json')).toBe('/path/to/file.json.lock');
    });
  });

  describe('acquireFileLockSync / releaseFileLockSync', () => {
    it('should acquire and release a lock successfully', () => {
      const lockPath = join(testDir, 'test.lock');
      const handle = acquireFileLockSync(lockPath);

      expect(handle).not.toBeNull();
      expect(existsSync(lockPath)).toBe(true);

      // Verify lock payload contains PID
      const payload = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(payload.pid).toBe(process.pid);
      expect(payload.timestamp).toBeGreaterThan(0);

      releaseFileLockSync(handle!);
      expect(existsSync(lockPath)).toBe(false);
    });

    it('should fail to acquire when lock is already held', () => {
      const lockPath = join(testDir, 'test.lock');
      const handle1 = acquireFileLockSync(lockPath);
      expect(handle1).not.toBeNull();

      // Second attempt should fail (same process, but O_EXCL prevents it)
      const handle2 = acquireFileLockSync(lockPath);
      expect(handle2).toBeNull();

      releaseFileLockSync(handle1!);
    });

    it('should reap stale lock from dead PID', () => {
      const lockPath = join(testDir, 'test.lock');

      // Create a fake lock file with a dead PID
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }),
      );

      // Backdate the file's mtime so it looks old to stat()
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      // Should reap the stale lock and succeed
      const handle = acquireFileLockSync(lockPath, { staleLockMs: 1000 });
      expect(handle).not.toBeNull();

      releaseFileLockSync(handle!);
    });

    it('should not reap lock from alive PID', () => {
      const lockPath = join(testDir, 'test.lock');

      // Create a lock file with current (alive) PID but old timestamp
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: Date.now() - 60_000 }),
      );

      // Should not reap because PID is alive
      const handle = acquireFileLockSync(lockPath, { staleLockMs: 1000 });
      expect(handle).toBeNull();

      // Cleanup
      rmSync(lockPath, { force: true });
    });

    it('should keep a dead-owner lock that was replaced after its payload was judged', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const freshPayload = JSON.stringify({ pid: process.pid, timestamp: Date.now() });
      // Liveness is probed after the stale payload was read; a live lock takes the path at that point.
      const spy = vi.spyOn(platform, 'isProcessAlive').mockImplementation(() => {
        writeFileSync(lockPath, freshPayload);
        return false;
      });
      try {
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(spy).toHaveBeenCalledWith(999999999);
        expect(readFileSync(lockPath, 'utf-8')).toBe(freshPayload);
      } finally {
        spy.mockRestore();
      }
    });

    it('should keep a dead-owner lock replaced after its payload was judged when hard links are unavailable', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const freshPayload = JSON.stringify({ pid: process.pid, timestamp: Date.now() });
      const spy = vi.spyOn(platform, 'isProcessAlive').mockImplementation(() => {
        writeFileSync(lockPath, freshPayload);
        return false;
      });
      const linkMock = fsModule.linkSync as unknown as ReturnType<typeof vi.fn>;
      const actualLink = linkMock.getMockImplementation() as (...args: unknown[]) => unknown;
      linkMock.mockImplementation(() => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      });
      try {
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(readFileSync(lockPath, 'utf-8')).toBe(freshPayload);
        expect(readdirSync(testDir)).toEqual(['test.lock']);
      } finally {
        spy.mockRestore();
        linkMock.mockImplementation(actualLink);
      }
    });

    it('should keep a fresh lock that takes the path of an unreadable dead-owner lock after it was judged', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const freshPayload = JSON.stringify({ pid: process.pid, timestamp: Date.now() });
      const openSyncMock = fsModule.openSync as unknown as ReturnType<typeof vi.fn>;
      const actualOpen = openSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
      let replaced = false;
      // The judging read fails because the stale lock is gone, and a live lock is created at the path before that failure is returned.
      openSyncMock.mockImplementation((...args: unknown[]) => {
        if (!replaced && args[0] === lockPath && (Number(args[1]) & fsModule.constants.O_CREAT) === 0) {
          replaced = true;
          rmSync(lockPath);
          writeFileSync(lockPath, freshPayload);
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
        }
        return actualOpen(...args);
      });
      try {
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(replaced).toBe(true);
        expect(readFileSync(lockPath, 'utf-8')).toBe(freshPayload);
        expect(readdirSync(testDir)).toEqual(['test.lock']);
      } finally {
        openSyncMock.mockImplementation(actualOpen);
      }
    });

    it.skipIf(process.platform === 'win32')('should throw when a dead-owner lock cannot be removed because the directory is read-only', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const renameMock = fsModule.renameSync as unknown as ReturnType<typeof vi.fn>;
      const actualRename = renameMock.getMockImplementation() as (...args: unknown[]) => unknown;
      renameMock.mockImplementation((...args: unknown[]) => {
        if (args[0] === lockPath) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return actualRename(...args);
      });
      try {
        let thrown: unknown = null;
        try {
          acquireFileLockSync(lockPath, { staleLockMs: 1000 });
        } catch (err) {
          thrown = err;
        }
        expect((thrown as NodeJS.ErrnoException | null)?.code).toBe('EACCES');
      } finally {
        renameMock.mockImplementation(actualRename);
      }
    });

    it('should treat an ENOENT from removing a dead-owner lock as already reaped', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const renameMock = fsModule.renameSync as unknown as ReturnType<typeof vi.fn>;
      const actualRename = renameMock.getMockImplementation() as (...args: unknown[]) => unknown;
      let injected = false;
      // Another process removes the lock first; the rename then reports ENOENT.
      renameMock.mockImplementation((...args: unknown[]) => {
        if (!injected && args[0] === lockPath) {
          injected = true;
          actualRename(...args);
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
        }
        return actualRename(...args);
      });
      try {
        const handle = acquireFileLockSync(lockPath, { staleLockMs: 1000 });
        expect(injected).toBe(true);
        expect(handle).not.toBeNull();
        releaseFileLockSync(handle!);
      } finally {
        renameMock.mockImplementation(actualRename);
      }
    });

    it.skipIf(process.platform === 'win32')('should take over a lock whose live PID now has another start identity', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('reused-start');
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now(), start: 'original-start', ...(ownPidNs ? { ns: ownPidNs } : {}) }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        const handle = acquireFileLockSync(lockPath, { staleLockMs: 1000 });
        expect(handle).not.toBeNull();
        releaseFileLockSync(handle!);
      } finally {
        spy.mockRestore();
      }
    });

    it('should keep a lock held by a live PID with the same start identity', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('same-start');
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now(), start: 'same-start', ...(ownPidNs ? { ns: ownPidNs } : {}) }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it('should keep a legacy lock without a start identity held by a live PID', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('other-start');
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now() }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
      } finally {
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')('should keep a lock held by a live PID whose current start identity is unreadable', () => {
      // The owner is the parent process: the own identity read in createLock must not satisfy the assertion.
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(null);
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, timestamp: Date.now(), start: 'recorded-start', ...(ownPidNs ? { ns: ownPidNs } : {}) }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(spy).toHaveBeenCalledWith(process.ppid);
      } finally {
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')('should keep a lock held by a live PID written in another PID namespace with another start identity', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('reused-start');
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, timestamp: Date.now(), start: 'original-start', ns: 'pid:[1]' }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(spy).not.toHaveBeenCalledWith(process.ppid);
      } finally {
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform !== 'linux')('should keep a lock without a PID namespace held by a live PID on linux', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('reused-start');
      try {
        const lockPath = join(testDir, 'test.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, timestamp: Date.now(), start: 'original-start' }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);

        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(spy).not.toHaveBeenCalledWith(process.ppid);
      } finally {
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')('should keep a fresh lock written between the owner read and its removal', () => {
      const lockPath = join(testDir, 'test.lock');
      const judged = JSON.stringify({ pid: process.ppid, timestamp: Date.now() - 60_000, start: 'original-start', ...(ownPidNs ? { ns: ownPidNs } : {}) });
      const fresh = JSON.stringify({ pid: process.pid, timestamp: Date.now(), start: 'own-start', ...(ownPidNs ? { ns: ownPidNs } : {}) });
      writeFileSync(lockPath, judged);
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      let swapped = false;
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockImplementation((pid: number) => {
        if (pid === process.ppid && !swapped) {
          // The owner is judged reused here; another process takes the path before this process removes the judged lock.
          swapped = true;
          writeFileSync(lockPath, fresh);
          return 'reused-start';
        }
        return pid === process.pid ? 'own-start' : null;
      });
      try {
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(swapped).toBe(true);
        expect(readFileSync(lockPath, 'utf-8')).toBe(fresh);
      } finally {
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform !== 'linux')('should record the own PID namespace in the lock payload on linux', () => {
      const lockPath = join(testDir, 'test.lock');
      const handle = acquireFileLockSync(lockPath);
      expect(handle).not.toBeNull();

      const payload = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(payload.ns).toBe(readlinkSync('/proc/self/ns/pid'));
      releaseFileLockSync(handle!);
    });

    it.skipIf(process.platform === 'win32')('should record the own start identity in the lock payload', () => {
      const lockPath = join(testDir, 'test.lock');
      const handle = acquireFileLockSync(lockPath);
      expect(handle).not.toBeNull();

      const payload = JSON.parse(readFileSync(lockPath, 'utf-8'));
      expect(payload.start).toBe(getProcessStartIdentitySync(process.pid) ?? undefined);
      releaseFileLockSync(handle!);
    });

    it.skipIf(process.platform === 'win32')('should read the own start identity at most once per process', () => {
      const lockPath = join(testDir, 'test.lock');
      releaseFileLockSync(acquireFileLockSync(lockPath)!);

      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync');
      try {
        for (let i = 0; i < 3; i++) {
          const handle = acquireFileLockSync(lockPath);
          expect(handle).not.toBeNull();
          releaseFileLockSync(handle!);
        }
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });

    it('should neither record nor trust a start identity on win32', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('reused-start');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const handle = acquireFileLockSync(lockPath);
        expect(handle).not.toBeNull();
        expect(JSON.parse(readFileSync(lockPath, 'utf-8')).start).toBeUndefined();
        releaseFileLockSync(handle!);

        // A legacy payload with a start identity still holds the lock while its live PID is alive.
        writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: Date.now(), start: 'original-start' }));
        const oldTime = new Date(Date.now() - 60_000);
        utimesSync(lockPath, oldTime, oldTime);
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(spy).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        spy.mockRestore();
      }
    });

    it.skipIf(process.platform === 'win32')('should read the own start identity before creating the lock file', async () => {
      const lockPath = join(testDir, 'order.lock');
      const probes: boolean[] = [];
      // A fresh module instance has an empty per-process identity cache, so the first lock must probe.
      vi.resetModules();
      vi.doMock('../platform/index.js', async (importOriginal) => ({
        ...(await importOriginal<typeof import('../platform/index.js')>()),
        getProcessStartIdentitySync: () => {
          probes.push(existsSync(lockPath));
          return 'ticks:9';
        },
      }));
      try {
        const fresh = await import('../lib/file-lock.js');
        const handle = fresh.acquireFileLockSync(lockPath);
        expect(handle).not.toBeNull();
        expect(probes).toEqual([false]);
        expect(JSON.parse(readFileSync(lockPath, 'utf-8')).start).toBe('ticks:9');
        fresh.releaseFileLockSync(handle!);
      } finally {
        vi.doUnmock('../platform/index.js');
        vi.resetModules();
      }
    });

    it('should keep a fresh incomplete payload during grace but reap a proven dead PID immediately', () => {
      const lockPath = join(testDir, 'test.lock');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000 };

      // An empty payload inside the publication window is not stale.
      writeFileSync(lockPath, '');
      expect(acquireFileLockSync(lockPath, opts)).toBeNull();

      // The same incomplete payload is reaped once past the grace period.
      const oldTime = new Date(Date.now() - 5000);
      utimesSync(lockPath, oldTime, oldTime);
      const reaped = acquireFileLockSync(lockPath, opts);
      expect(reaped).not.toBeNull();
      releaseFileLockSync(reaped!);

      // A complete payload naming a dead PID is reaped without waiting for the grace period, even with a future mtime.
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      const future = new Date(Date.now() + 5000);
      utimesSync(lockPath, future, future);
      const dead = acquireFileLockSync(lockPath, opts);
      expect(dead).not.toBeNull();
      releaseFileLockSync(dead!);
    });

    it('should keep a dead-owner lock held while a related child PID is alive', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: getProcessStartIdentitySync(process.pid) }));

      expect(acquireFileLockSync(lockPath, opts)).toBeNull();

      writeFileSync(childPidFile, JSON.stringify({ pid: 999999999, start: 'dead' }));
      const handle = acquireFileLockSync(lockPath, opts);
      expect(handle).not.toBeNull();
      releaseFileLockSync(handle!);
    });

    it('should not treat a reused live PID with another start identity as a live child', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: 'unrelated-start-identity' }));

      const handle = acquireFileLockSync(lockPath, opts);
      expect(handle).not.toBeNull();
      releaseFileLockSync(handle!);
    });

    it('should fall back to PID liveness when the child start identity is unavailable', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: null }));

      expect(acquireFileLockSync(lockPath, opts)).toBeNull();
    });

    it('should fall back to PID liveness when the reader cannot probe the child start identity', () => {
      const spy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue(null);
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: 'recorded-start' }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        expect(spy).toHaveBeenCalledWith(process.pid);
      } finally {
        spy.mockRestore();
      }
    });

    it('should check native Windows descendants when the sidecar PID is dead', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      spawnSyncMock.mockReturnValueOnce({
        status: 0, stdout: 'yes', stderr: '', output: [], pid: 1, signal: null,
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: 999999998, start: 'dead' }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        expect(spawnSyncMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.any(Object));
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        spawnSyncMock.mockClear();
      }
    });

    it('should retain a lock when the native Windows descendant probe fails', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      spawnSyncMock.mockReturnValueOnce({
        status: 1, stdout: '', stderr: 'probe failed', output: [], pid: 1, signal: null,
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: 999999998, start: 'dead' }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        expect(spawnSyncMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.any(Object));
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        spawnSyncMock.mockClear();
      }
    });

    it('should ignore post-reuse native Windows descendants when the sidecar PID belongs to a reused process', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('ticks:2');
      const actualSpawnSync = spawnSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
      spawnSyncMock.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'powershell') {
          return { status: 0, stdout: 'no', stderr: '', output: [], pid: 1, signal: null };
        }
        return actualSpawnSync(...args);
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: 'ticks:1' }));

        const handle = acquireFileLockSync(lockPath, opts);
        expect(handle).not.toBeNull();
        expect(spawnSyncMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.any(Object));
        const command = (spawnSyncMock.mock.calls[0]?.[1] as string[])[3] ?? '';
        expect(command).toContain('CreationDate');
        expect(command).toContain('-ge 1');
        expect(command).toContain('-lt 2');
        expect(command).toContain('-ErrorAction Stop');
        releaseFileLockSync(handle!);
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        identitySpy.mockRestore();
        spawnSyncMock.mockImplementation(actualSpawnSync);
        spawnSyncMock.mockClear();
      }
    });

    it('should retain a live wrapper ownership fence after its child exits', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      writeFileSync(childPidFile, JSON.stringify({
        pid: 999999998,
        start: 'ticks:1',
        token: 'unused',
        wrapperPid: process.pid,
        wrapperStart: getProcessStartIdentitySync(process.pid),
      }));

      expect(acquireFileLockSync(lockPath, opts)).toBeNull();
    });

    it('should ignore a completed sidecar marker whose removal failed', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({
          pid: 999999998, start: 'ticks:1', cleanupPending: false,
        }));

        const handle = acquireFileLockSync(lockPath, opts);
        expect(handle).not.toBeNull();
        expect(spawnSyncMock.mock.calls.some((c) => c[0] === 'powershell')).toBe(false);
        releaseFileLockSync(handle!);
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        spawnSyncMock.mockClear();
      }
    });

    it('should retain the lock when the Windows CIM descendant probe reports an error with status 0', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      spawnSyncMock.mockReturnValueOnce({
        status: 0, stdout: 'no', stderr: 'Get-CimInstance failed', output: [], pid: 1, signal: null,
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: 999999998, start: 'dead' }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        const command = (spawnSyncMock.mock.calls[0]?.[1] as string[])[3] ?? '';
        expect(command).toContain("$ErrorActionPreference = 'Stop'");
        expect(command).toContain('-ErrorAction Stop');
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        spawnSyncMock.mockClear();
      }
    });

    it('should retain the lock for a surviving pre-reuse Windows child after PID reuse', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const spawnSyncMock = childProcess.spawnSync as unknown as ReturnType<typeof vi.fn>;
      const identitySpy = vi.spyOn(platform, 'getProcessStartIdentitySync').mockReturnValue('ticks:2');
      spawnSyncMock.mockReturnValueOnce({
        status: 0, stdout: 'yes', stderr: '', output: [], pid: 1, signal: null,
      });
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true, enumerable: true, writable: false });
      try {
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: process.pid, start: 'ticks:1' }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        expect(spawnSyncMock).toHaveBeenCalledWith('powershell', expect.any(Array), expect.any(Object));
      } finally {
        Object.defineProperty(process, 'platform', originalPlatform);
        identitySpy.mockRestore();
        spawnSyncMock.mockClear();
      }
    });

    it('should recheck the child fence after acquiring the lock', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      const openSyncMock = fsModule.openSync as unknown as ReturnType<typeof vi.fn>;
      const actualOpen = openSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
      let injected = false;
      openSyncMock.mockImplementation((...args: unknown[]) => {
        if (!injected && args[0] === lockPath) {
          injected = true;
          writeFileSync(childPidFile, JSON.stringify({
            pid: process.pid,
            start: getProcessStartIdentitySync(process.pid),
            cleanupPending: true,
          }));
        }
        return actualOpen(...args);
      });
      try {
        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
        expect(injected).toBe(true);
        expect(existsSync(lockPath)).toBe(false);
      } finally {
        openSyncMock.mockImplementation(actualOpen);
      }
    });

    it('should retain the lock when a related sidecar cannot be inspected', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      mkdirSync(childPidFile);
      try {
        expect(acquireFileLockSync(lockPath, opts)).toBeNull();
      } finally {
        rmSync(childPidFile, { recursive: true, force: true });
      }
      const handle = acquireFileLockSync(lockPath, opts);
      expect(handle).not.toBeNull();
      releaseFileLockSync(handle!);
    });

    it.skipIf(process.platform !== 'linux')('should refuse a new lock while a cleanup-pending child is alive, then recover', async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(childPidFile, JSON.stringify({
          pid: child.pid,
          start: getProcessStartIdentitySync(child.pid!),
          cleanupPending: true,
        }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();

        child.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('exit', () => resolve());
        });
        const handle = acquireFileLockSync(lockPath, opts);
        expect(handle).not.toBeNull();
        releaseFileLockSync(handle!);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    });

    it.skipIf(process.platform !== 'linux')('should keep a lock held while a sidecar token process is alive', async () => {
      const token = `tok-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, OMC_FLEET_GH_TOKEN: token },
        stdio: 'ignore',
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const lockPath = join(testDir, 'test.lock');
        const childPidFile = join(testDir, 'test.lock.child');
        const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: 999999999, start: 'dead', token }));

        expect(acquireFileLockSync(lockPath, opts)).toBeNull();

        child.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('exit', () => resolve());
        });
        const handle = acquireFileLockSync(lockPath, opts);
        expect(handle).not.toBeNull();
        releaseFileLockSync(handle!);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    });

    it('should honor fresh and expired pending marker child markers', () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const opts = { staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile] };
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
      writeFileSync(childPidFile, 'pending');

      expect(acquireFileLockSync(lockPath, opts)).toBeNull();

      const oldTime = new Date(Date.now() - 5000);
      utimesSync(childPidFile, oldTime, oldTime);
      const handle = acquireFileLockSync(lockPath, opts);
      expect(handle).not.toBeNull();
      releaseFileLockSync(handle!);
    });

    it.skipIf(process.platform !== 'linux')('should treat a zombie related child PID as dead', async () => {
      const lockPath = join(testDir, 'test.lock');
      const childPidFile = join(testDir, 'test.lock.child');
      const child = spawn('sh', ['-c', 'exit 0']);
      try {
        const deadline = Date.now() + 2000;
        for (;;) {
          try {
            const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf-8');
            const closeParen = stat.lastIndexOf(')');
            if (stat.charAt(closeParen + 2) === 'Z') break;
          } catch {
            // proc entry not ready yet
          }
          if (Date.now() > deadline) throw new Error('child did not become a zombie');
        }
        writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() }));
        writeFileSync(childPidFile, JSON.stringify({ pid: child.pid, start: getProcessStartIdentitySync(child.pid!) }));

        const handle = acquireFileLockSync(lockPath, {
          staleLockMs: 0, incompleteGraceMs: 1000, relatedPidFiles: [childPidFile],
        });
        expect(handle).not.toBeNull();
        releaseFileLockSync(handle!);
      } finally {
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('exit', () => resolve());
        });
      }
    });

    it.skipIf(process.platform === 'win32' || getProcessStartIdentitySync(process.pid) === null)('should reap an old lock whose PID another process has taken', () => {
      const lockPath = join(testDir, 'test.lock');

      // This process is alive, but the recorded start identity is not its own: the holder is gone.
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: 0, start: 'another-process', ...(ownPidNs ? { ns: ownPidNs } : {}) }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      const handle = acquireFileLockSync(lockPath, { staleLockMs: 1000 });
      expect(handle).not.toBeNull();

      releaseFileLockSync(handle!);
    });

    it.skipIf(getProcessStartIdentitySync(process.pid) === null)('should not reap an old lock whose recorded start identity matches its live PID', () => {
      const lockPath = join(testDir, 'test.lock');

      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: 0, start: getProcessStartIdentitySync(process.pid), ...(ownPidNs ? { ns: ownPidNs } : {}) }),
      );
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();

      rmSync(lockPath, { force: true });
    });

    it('should record the holder start identity in a lock acquired without options', () => {
      const ownedPath = join(testDir, 'owned.lock');
      const ownedHandle = acquireFileLockSync(ownedPath);
      const expected = process.platform === 'win32' ? null : getProcessStartIdentitySync(process.pid);
      expect(JSON.parse(readFileSync(ownedPath, 'utf-8')).start ?? null).toBe(expected);
      releaseFileLockSync(ownedHandle!);
    });

    it('should retry with timeout and acquire stale lock', () => {
      const lockPath = join(testDir, 'test.lock');

      // Create a lock held by a dead PID with old mtime
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }),
      );
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      // Acquire with retry -- should detect stale and reap on retry
      const handle = acquireFileLockSync(lockPath, { timeoutMs: 1000, retryDelayMs: 50, staleLockMs: 1000 });
      expect(handle).not.toBeNull();

      releaseFileLockSync(handle!);
    });

    it.skipIf(process.platform === 'win32')('should reap a FIFO at the lock path without blocking', () => {
      const lockPath = join(testDir, 'fifo.lock');
      execFileSync('mkfifo', [lockPath]);
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);

      const start = Date.now();
      const handle = acquireFileLockSync(lockPath, { timeoutMs: 1000, staleLockMs: 1000 });
      expect(handle).not.toBeNull();
      expect(Date.now() - start).toBeLessThan(500);
      expect(statSync(lockPath).isFile()).toBe(true);

      releaseFileLockSync(handle!);
      expect(existsSync(lockPath)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('should rethrow EPERM when a stale FIFO at the lock path cannot be removed', () => {
      const lockPath = join(testDir, 'fifo-eperm.lock');
      execFileSync('mkfifo', [lockPath]);
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const renameMock = fsModule.renameSync as unknown as ReturnType<typeof vi.fn>;
      const actualRename = renameMock.getMockImplementation() as (...args: unknown[]) => unknown;
      renameMock.mockImplementation((...args: unknown[]) => {
        if (args[0] === lockPath) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return actualRename(...args);
      });
      try {
        let thrown: unknown = null;
        try {
          acquireFileLockSync(lockPath, { staleLockMs: 1000 });
        } catch (err) {
          thrown = err;
        }
        expect((thrown as NodeJS.ErrnoException | null)?.code).toBe('EPERM');
        expect(statSync(lockPath).isFIFO()).toBe(true);
      } finally {
        renameMock.mockImplementation(actualRename);
      }
    });

    it('should keep a stale directory at the lock path and report the lock held', () => {
      const lockPath = join(testDir, 'test.lock');
      mkdirSync(lockPath);
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const unlinkMock = fsModule.unlinkSync as unknown as ReturnType<typeof vi.fn>;
      const actualUnlink = unlinkMock.getMockImplementation() as (...args: unknown[]) => unknown;
      unlinkMock.mockImplementation((...args: unknown[]) => {
        if (args[0] === lockPath) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return actualUnlink(...args);
      });
      try {
        expect(acquireFileLockSync(lockPath, { staleLockMs: 1000 })).toBeNull();
        expect(statSync(lockPath).isDirectory()).toBe(true);
      } finally {
        unlinkMock.mockImplementation(actualUnlink);
      }
    });

    it.skipIf(process.platform === 'win32')('should rethrow EPERM when a stale regular file that cannot be read cannot be removed', () => {
      const lockPath = join(testDir, 'test.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: 999999999, timestamp: Date.now() - 60_000 }));
      const oldTime = new Date(Date.now() - 60_000);
      utimesSync(lockPath, oldTime, oldTime);
      const openSyncMock = fsModule.openSync as unknown as ReturnType<typeof vi.fn>;
      const actualOpen = openSyncMock.getMockImplementation() as (...args: unknown[]) => unknown;
      openSyncMock.mockImplementation((...args: unknown[]) => {
        // Reads of the lock path are refused; the exclusive create still reaches the real open.
        if (args[0] === lockPath && (Number(args[1]) & fsModule.constants.O_CREAT) === 0) {
          throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        }
        return actualOpen(...args);
      });
      const renameMock = fsModule.renameSync as unknown as ReturnType<typeof vi.fn>;
      const actualRename = renameMock.getMockImplementation() as (...args: unknown[]) => unknown;
      renameMock.mockImplementation((...args: unknown[]) => {
        if (args[0] === lockPath) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
        return actualRename(...args);
      });
      try {
        let thrown: unknown = null;
        try {
          acquireFileLockSync(lockPath, { staleLockMs: 1000 });
        } catch (err) {
          thrown = err;
        }
        expect((thrown as NodeJS.ErrnoException | null)?.code).toBe('EPERM');
        expect(existsSync(lockPath)).toBe(true);
      } finally {
        openSyncMock.mockImplementation(actualOpen);
        renameMock.mockImplementation(actualRename);
      }
    });

    it('should fail after timeout expires', () => {
      const lockPath = join(testDir, 'test.lock');

      // Create a lock held by current (alive) PID
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
      );

      const start = Date.now();
      const handle = acquireFileLockSync(lockPath, { timeoutMs: 200, retryDelayMs: 50 });
      const elapsed = Date.now() - start;

      expect(handle).toBeNull();
      expect(elapsed).toBeGreaterThanOrEqual(150); // Should have waited

      // Cleanup
      rmSync(lockPath, { force: true });
    });
  });

  describe('withFileLockSync', () => {
    it('should execute function under lock and release', () => {
      const lockPath = join(testDir, 'test.lock');
      const result = withFileLockSync(lockPath, () => {
        expect(existsSync(lockPath)).toBe(true);
        return 42;
      });

      expect(result).toBe(42);
      expect(existsSync(lockPath)).toBe(false);
    });

    it('should release lock even on error', () => {
      const lockPath = join(testDir, 'test.lock');

      expect(() => {
        withFileLockSync(lockPath, () => {
          throw new Error('test error');
        });
      }).toThrow('test error');

      expect(existsSync(lockPath)).toBe(false);
    });

    it('should throw when lock cannot be acquired', () => {
      const lockPath = join(testDir, 'test.lock');

      // Hold the lock
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid, timestamp: Date.now() }),
      );

      expect(() => {
        withFileLockSync(lockPath, () => 'should not run');
      }).toThrow('Failed to acquire file lock');

      // Cleanup
      rmSync(lockPath, { force: true });
    });
  });

  describe('acquireFileLock (async)', () => {
    it('should acquire and release a lock successfully', async () => {
      const lockPath = join(testDir, 'test-async.lock');
      const handle = await acquireFileLock(lockPath);

      expect(handle).not.toBeNull();
      expect(existsSync(lockPath)).toBe(true);

      releaseFileLock(handle!);
      expect(existsSync(lockPath)).toBe(false);
    });

    it('should retry with timeout and acquire when lock is released', async () => {
      const lockPath = join(testDir, 'test-async.lock');
      const handle1 = await acquireFileLock(lockPath);
      expect(handle1).not.toBeNull();

      // Release after a short delay
      setTimeout(() => {
        releaseFileLock(handle1!);
      }, 100);

      const handle2 = await acquireFileLock(lockPath, { timeoutMs: 1000, retryDelayMs: 50 });
      expect(handle2).not.toBeNull();

      releaseFileLock(handle2!);
    });
  });

  describe('withFileLock (async)', () => {
    it('should execute async function under lock and release', async () => {
      const lockPath = join(testDir, 'test-async.lock');
      const result = await withFileLock(lockPath, async () => {
        expect(existsSync(lockPath)).toBe(true);
        return 'async-result';
      });

      expect(result).toBe('async-result');
      expect(existsSync(lockPath)).toBe(false);
    });

    it('should release lock even on async error', async () => {
      const lockPath = join(testDir, 'test-async.lock');

      await expect(
        withFileLock(lockPath, async () => {
          throw new Error('async error');
        }),
      ).rejects.toThrow('async error');

      expect(existsSync(lockPath)).toBe(false);
    });
  });

  describe('concurrent writes with locking', () => {
    it('should prevent data loss with concurrent notepad-style writes', () => {
      const dataPath = join(testDir, 'data.txt');
      const lockPath = lockPathFor(dataPath);
      writeFileSync(dataPath, '');

      // Simulate 10 concurrent writers, each appending a unique line
      const results: boolean[] = [];
      for (let i = 0; i < 10; i++) {
        try {
          withFileLockSync(lockPath, () => {
            const current = readFileSync(dataPath, 'utf-8');
            writeFileSync(dataPath, current + `line-${i}\n`);
          }, { timeoutMs: 5000 });
          results.push(true);
        } catch {
          results.push(false);
        }
      }

      // All writes should succeed
      expect(results.every(r => r)).toBe(true);

      // All 10 lines should be present (no data loss)
      const final = readFileSync(dataPath, 'utf-8');
      const lines = final.trim().split('\n');
      expect(lines).toHaveLength(10);
      for (let i = 0; i < 10; i++) {
        expect(lines).toContain(`line-${i}`);
      }
    });

    it('should prevent data loss with concurrent async writes', async () => {
      const dataPath = join(testDir, 'data-async.json');
      const lockPath = lockPathFor(dataPath);
      writeFileSync(dataPath, JSON.stringify({ items: [] }));

      // Launch 10 concurrent async writers
      const writers = Array.from({ length: 10 }, (_, i) =>
        withFileLock(lockPath, async () => {
          const content = JSON.parse(readFileSync(dataPath, 'utf-8'));
          content.items.push(`item-${i}`);
          writeFileSync(dataPath, JSON.stringify(content));
        }, { timeoutMs: 5000 }),
      );

      await Promise.all(writers);

      // All 10 items should be present
      const final = JSON.parse(readFileSync(dataPath, 'utf-8'));
      expect(final.items).toHaveLength(10);
      for (let i = 0; i < 10; i++) {
        expect(final.items).toContain(`item-${i}`);
      }
    });
  });
});
