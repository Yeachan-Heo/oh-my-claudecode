import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { SessionLock } from '../session-lock.js';

const FIFTY_NINE_SECONDS_MS = 59 * 1000;
const SIXTY_ONE_SECONDS_MS = 61 * 1000;
const TWO_MINUTES_MS = 2 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;

// Each test runs with XDG_RUNTIME_DIR pointed at its own temp root, so lock files and
// session directories never land in the developer's real runtime directory.
let tmpRuntimeRoot: string;
let originalXdgRuntimeDir: string | undefined;

function newTestSessionId(label: string): string {
  return `session-lock-test-${label}-${process.pid}-${Date.now()}`;
}

async function writeLockFile(lockPath: string, content: string, ageMs: number): Promise<void> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  await fs.writeFile(lockPath, content, 'utf8');
  const mtime = new Date(Date.now() - ageMs);
  await fs.utimes(lockPath, mtime, mtime);
}

beforeEach(async () => {
  originalXdgRuntimeDir = process.env.XDG_RUNTIME_DIR;
  tmpRuntimeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omc-session-lock-test-'));
  await fs.chmod(tmpRuntimeRoot, 0o700);
  process.env.XDG_RUNTIME_DIR = tmpRuntimeRoot;
});

afterEach(async () => {
  if (originalXdgRuntimeDir === undefined) {
    delete process.env.XDG_RUNTIME_DIR;
  } else {
    process.env.XDG_RUNTIME_DIR = originalXdgRuntimeDir;
  }
  await fs.rm(tmpRuntimeRoot, { recursive: true, force: true });
});

describe('SessionLock with an unusable lock file', () => {
  it('breaks an empty lock file once it is stale', async () => {
    const lock = new SessionLock(newTestSessionId('empty-stale'));
    await writeLockFile(lock.getLockPath(), '', TEN_MINUTES_MS);

    await lock.acquire(1000);

    expect(lock.isHeld()).toBe(true);
    await lock.release();
  });

  it('breaks a truncated lock file once it is stale', async () => {
    const lock = new SessionLock(newTestSessionId('truncated-stale'));
    await writeLockFile(lock.getLockPath(), '{', TEN_MINUTES_MS);

    await lock.acquire(1000);

    expect(lock.isHeld()).toBe(true);
    await lock.release();
  });

  it('breaks a lock file with an unparseable acquiredAt once it is stale', async () => {
    const lock = new SessionLock(newTestSessionId('bad-date-stale'));
    const content = JSON.stringify({
      lockId: 'stale-lock-with-bad-date',
      pid: 999999,
      hostname: 'some-other-host',
      acquiredAt: 'not-a-date',
    });
    await writeLockFile(lock.getLockPath(), content, TEN_MINUTES_MS);

    await lock.acquire(1000);

    expect(lock.isHeld()).toBe(true);
    await lock.release();
  });

  it('keeps a fresh empty lock file, which another process may still be writing', async () => {
    const lock = new SessionLock(newTestSessionId('empty-fresh'));
    await writeLockFile(lock.getLockPath(), '', 0);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
    expect(lock.isHeld()).toBe(false);
  });

  it('keeps an empty lock file younger than five minutes', async () => {
    const lock = new SessionLock(newTestSessionId('empty-two-minutes'));
    await writeLockFile(lock.getLockPath(), '', TWO_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
  });

  it('keeps a stale lock file without a hostname while its holder is alive', async () => {
    const lock = new SessionLock(newTestSessionId('no-host-alive'));
    const content = JSON.stringify({
      lockId: 'live-lock-without-host',
      pid: process.pid,
      hostname: '',
      acquiredAt: new Date().toISOString(),
    });
    await writeLockFile(lock.getLockPath(), content, TEN_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
  });

  it('keeps a stale lock file with an unparseable acquiredAt while its holder is alive', async () => {
    const lock = new SessionLock(newTestSessionId('bad-date-alive'));
    const content = JSON.stringify({
      lockId: 'live-lock-with-bad-date',
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: 'not-a-date',
    });
    await writeLockFile(lock.getLockPath(), content, TEN_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
  });

  it('keeps a remote lock file with an unparseable acquiredAt until it is five minutes old', async () => {
    const lock = new SessionLock(newTestSessionId('bad-date-remote-two-minutes'));
    const content = JSON.stringify({
      lockId: 'remote-lock-with-bad-date',
      pid: 999999,
      hostname: 'some-other-host',
      acquiredAt: 'not-a-date',
    });
    await writeLockFile(lock.getLockPath(), content, TWO_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
  });

  it('reports stale_broken when it breaks an empty stale lock file', async () => {
    const lock = new SessionLock(newTestSessionId('empty-stale-reason'));
    await writeLockFile(lock.getLockPath(), '', TEN_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(true);
    expect(result.reason).toBe('stale_broken');
    await lock.release();
  });

  it('breaks a stale unusable lock whose local holder is dead, even with an unparseable acquiredAt', async () => {
    const lock = new SessionLock(newTestSessionId('bad-date-dead-local'));
    const content = JSON.stringify({
      lockId: 'dead-lock-with-bad-date',
      pid: 999999,
      hostname: os.hostname(),
      acquiredAt: 'not-a-date',
    });
    await writeLockFile(lock.getLockPath(), content, TEN_MINUTES_MS);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(true);
    expect(result.reason).toBe('stale_broken');
    await lock.release();
  });

  it('keeps a stale symlink at the lock path and leaves its target intact', async () => {
    const lock = new SessionLock(newTestSessionId('symlink-stale'));
    const lockPath = lock.getLockPath();
    const targetPath = path.join(path.dirname(lockPath), 'symlink-target.txt');
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(targetPath, 'target-content', 'utf8');
    await fs.symlink(targetPath, lockPath);
    const mtime = new Date(Date.now() - TEN_MINUTES_MS);
    await fs.lutimes(lockPath, mtime, mtime);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
    expect((await fs.lstat(lockPath)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('target-content');
  });

  it('keeps a stale lock path that is a directory and cannot be read as a lock file', async () => {
    const lock = new SessionLock(newTestSessionId('directory-stale'));
    const lockPath = lock.getLockPath();
    await fs.mkdir(lockPath, { recursive: true });
    const mtime = new Date(Date.now() - TEN_MINUTES_MS);
    await fs.utimes(lockPath, mtime, mtime);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
    expect((await fs.stat(lockPath)).isDirectory()).toBe(true);
  });

  it('keeps a lock with a dead holder that was acquired 59 seconds ago', async () => {
    const lock = new SessionLock(newTestSessionId('dead-holder-59s'));
    const content = JSON.stringify({
      lockId: 'dead-holder-59-seconds',
      pid: 999999,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - FIFTY_NINE_SECONDS_MS).toISOString(),
    });
    await writeLockFile(lock.getLockPath(), content, 0);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe('held_by_other');
  });

  it('breaks a lock with a dead holder that was acquired 61 seconds ago', async () => {
    const lock = new SessionLock(newTestSessionId('dead-holder-61s'));
    const content = JSON.stringify({
      lockId: 'dead-holder-61-seconds',
      pid: 999999,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - SIXTY_ONE_SECONDS_MS).toISOString(),
    });
    await writeLockFile(lock.getLockPath(), content, 0);

    const result = await lock.tryAcquire();

    expect(result.acquired).toBe(true);
    expect(result.reason).toBe('stale_broken');
    await lock.release();
  });
});
