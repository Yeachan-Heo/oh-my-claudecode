import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { SessionLock } from '../session-lock.js';

const TWO_MINUTES_MS = 2 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;

// Each test uses its own session, so its lock file lives in its own session directory.
const testSessionIds: string[] = [];

function newTestSessionId(label: string): string {
  const sessionId = `session-lock-test-${label}-${process.pid}-${Date.now()}`;
  testSessionIds.push(sessionId);
  return sessionId;
}

async function writeLockFile(lockPath: string, content: string, ageMs: number): Promise<void> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  await fs.writeFile(lockPath, content, 'utf8');
  const mtime = new Date(Date.now() - ageMs);
  await fs.utimes(lockPath, mtime, mtime);
}

afterEach(async () => {
  for (const sessionId of testSessionIds.splice(0)) {
    const sessionDir = path.dirname(new SessionLock(sessionId).getLockPath());
    await fs.rm(sessionDir, { recursive: true, force: true });
  }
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
});
