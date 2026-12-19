/* global process */
import { afterAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

// The task lock of the batch ledger, on a task directory of its own.
const require = createRequire(import.meta.url);
const ledger = require('../../../scripts/provider/lib/batch-ledger.cjs');

const dirs = [];
function taskDir(lockBody, { ageMs = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'batch-ledger-lock-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'task.json'), '{}\n');
  if (lockBody !== null) {
    const lock = join(dir, 'lock');
    writeFileSync(lock, lockBody);
    if (ageMs > 0) {
      const past = (Date.now() - ageMs) / 1000;
      utimesSync(lock, past, past);
    }
  }
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('batch ledger lock', () => {
  it('a lock that is empty and fresh is a live holder: the command is busy and the message names the lock', async () => {
    const dir = taskDir('');
    const failure = await ledger.withLock(dir, async () => 'ran').then(() => null, (error) => error);
    expect(failure?.message).toContain('task is busy');
    expect(failure?.message).toContain(join(dir, 'lock'));
    expect(existsSync(join(dir, 'lock'))).toBe(true);
  });

  it('an empty lock older than the stale limit is an orphan: it is taken over, run, and released', async () => {
    const dir = taskDir('', { ageMs: 60_000 });
    const result = await ledger.withLock(dir, async () => 'ran');
    expect(result).toBe('ran');
    expect(existsSync(join(dir, 'lock'))).toBe(false);
  });

  it('a lock whose holder on this host is gone is an orphan and is taken over', async () => {
    const dead = JSON.stringify({ pid: 2147483646, host: hostname(), at: new Date().toISOString() });
    const dir = taskDir(`${dead}\n`);
    const result = await ledger.withLock(dir, async () => 'ran');
    expect(result).toBe('ran');
    expect(existsSync(join(dir, 'lock'))).toBe(false);
  });

  it('a lock that changed during the takeover is put back: the live holder keeps it and the command is busy', async () => {
    const dead = JSON.stringify({ pid: 2147483646, host: hostname(), at: new Date().toISOString() });
    const live = `${JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() })}\n`;
    const dir = taskDir(`${dead}\n`);
    let ran = false;
    const failure = await ledger
      .withLock(dir, async () => { ran = true; }, { beforeTakeover: () => writeFileSync(join(dir, 'lock'), live) })
      .then(() => null, (error) => error);
    expect(failure?.message).toContain('task is busy');
    expect(ran).toBe(false);
    expect(readFileSync(join(dir, 'lock'), 'utf8')).toBe(live);
  });

  it('release removes only the lock this command wrote: a lock another holder wrote meanwhile is left in place', async () => {
    const dir = taskDir(null);
    const other = `${JSON.stringify({ pid: 1, host: `${hostname()}-elsewhere`, at: new Date().toISOString() })}\n`;
    await ledger.withLock(dir, async () => {
      writeFileSync(join(dir, 'lock'), other);
    });
    expect(readFileSync(join(dir, 'lock'), 'utf8')).toBe(other);
  });

  it('a lock of another host is never taken over, whatever its age', async () => {
    const other = JSON.stringify({ pid: 2147483646, host: `${hostname()}-elsewhere`, at: new Date().toISOString() });
    const dir = taskDir(`${other}\n`, { ageMs: 60_000 });
    const failure = await ledger.withLock(dir, async () => 'ran').then(() => null, (error) => error);
    expect(failure?.message).toContain('task is busy');
  });
});
