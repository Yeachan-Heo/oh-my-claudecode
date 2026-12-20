import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';

import { SessionLock } from '../session-lock.js';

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
});
