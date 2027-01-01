import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import type { FileHandle } from 'fs/promises';

import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  openSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { pathToFileURL } from 'node:url';
import { getProcessStartIdentitySync } from '../../platform/process-utils.js';
// @ts-expect-error Hook runtime source is intentionally JavaScript-only.
import { acquireStateFileLockAtPathSync, getStateFileLockDiagnostic, getStateFileLockFailureKind, getStateFileLockFailureMessage, releaseStateFileLockSync, withStateFileLockAtPathSync, withStateFileLockSync } from '../../../scripts/lib/atomic-write.mjs';

import { tmpdir } from 'os';

const fsSyncControl = vi.hoisted(() => ({
  accessDenied: false,
  // Refuse renames of temporary files, as Windows does for a file another process holds open.
  renameBusy: false,
  // Fail the next positional or sequential write once.
  failNextWrite: false,
}));

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    accessSync: (...args: Parameters<typeof actual.accessSync>) => {
      if (fsSyncControl.accessDenied) {
        throw Object.assign(new Error(`EACCES: permission denied, access '${String(args[0])}'`), { code: 'EACCES' });
      }
      return actual.accessSync(...args);
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsSyncControl.renameBusy && String(args[0]).includes('.tmp.')) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${String(args[0])}'`), { code: 'EBUSY' });
      }
      return actual.renameSync(...args);
    },
    writeSync: (...args: Parameters<typeof actual.writeSync>) => {
      if (fsSyncControl.failNextWrite) {
        fsSyncControl.failNextWrite = false;
        throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' });
      }
      return actual.writeSync(...args);
    },
  };
});

const fsPromisesControl = vi.hoisted(() => ({
  renameHook: undefined as undefined | ((from: string | URL, to: string | URL) => Promise<void>),
  openHook: undefined as undefined | (() => Promise<void>),
  writeHook: undefined as undefined | ((fd: FileHandle) => void),
}));

vi.mock('fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    rename: async (from: string | URL, to: string | URL) => {
      await fsPromisesControl.renameHook?.(from, to);
      await actual.rename(from, to);
    },
    open: async (
      filePath: Parameters<typeof actual.open>[0],
      flags: Parameters<typeof actual.open>[1],
      mode?: Parameters<typeof actual.open>[2],
    ) => {
      await fsPromisesControl.openHook?.();
      const fd = await actual.open(filePath, flags, mode);
      fsPromisesControl.writeHook?.(fd);
      return fd;
    },
  };
});

import {
  atomicReplaceUserFileSync,
  atomicWriteBatchSync,
  atomicWriteFileSync,
  atomicWriteJson,
  fileIdentityOf,
  sameFileIdentity,
} from '../atomic-write.js';

// SQLite's busy handler sums the sleeps it requests (about 75 ms of them here)
// instead of watching a clock, so a loaded or virtualized runner stretches the
// real wait: macOS CI runners were observed at 533 and 575 ms for 75 ms. The
// ceiling stays well under the 2000 ms default busy timeout, so a lock call
// that ignores the caller's value still fails, while the floor proves the
// caller's value was waited on at all.
const SQLITE_CONTENTION_BUSY_TIMEOUT_MS = 75;
const SQLITE_CONTENTION_MIN_WAIT_MS = 50;
const SQLITE_CONTENTION_RUNNER_MARGIN_MS = 1000;
// Matches the state-lock default busy timeout (2000 ms), so the early-BUSY retry does not depend on how long the first database open takes on a slow runner.
const SQLITE_EARLY_BUSY_RETRY_TIMEOUT_MS = 2000;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return { promise: new Promise<void>(done => { resolve = done; }), resolve };
}

describe('atomicWriteJson', () => {
  const directories: string[] = [];

  afterEach(() => {
    fsPromisesControl.renameHook = undefined;
    fsPromisesControl.openHook = undefined;
    fsPromisesControl.writeHook = undefined;
    delete process.env.OMC_TEST_FLOCK_AVAILABLE;
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('publishes only complete JSON while rename is pending', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const oldValue = { status: 'old' };
    const nextValue = { status: 'new', items: ['complete'] };
    const renameEntered = deferred();
    const releaseRename = deferred();
    writeFileSync(filePath, JSON.stringify(oldValue));
    fsPromisesControl.renameHook = async (_from, to) => {
      if (to === filePath) {
        renameEntered.resolve();
        await releaseRename.promise;
      }
    };

    const writer = atomicWriteJson(filePath, nextValue);
    try {
      await renameEntered.promise;
      expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(oldValue);
    } finally {
      releaseRename.resolve();
    }
    await writer;

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(nextValue);
  });

  it('completes short writes before renaming the JSON payload', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-short-write-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const nextValue = { status: 'new', items: ['complete', 'utf8-✓'] };
    const expectedContent = JSON.stringify(nextValue, null, 2);
    const writeOffsets: number[] = [];

    fsPromisesControl.writeHook = fd => {
      const originalWrite = fd.write.bind(fd);
      Object.defineProperty(fd, 'write', {
        value: async (buffer: Buffer, offset: number, length: number, position: number) => {
          writeOffsets.push(offset);
          return originalWrite(buffer, offset, Math.min(length, 3), position);
        },
      });
    };
    fsPromisesControl.renameHook = async (from, to) => {
      if (to === filePath) {
        expect(readFileSync(from)).toEqual(Buffer.from(expectedContent, 'utf8'));
      }
    };

    await atomicWriteJson(filePath, nextValue);

    expect(writeOffsets).toEqual(
      Array.from({ length: Math.ceil(Buffer.byteLength(expectedContent) / 3) }, (_, index) => index * 3),
    );
    expect(readFileSync(filePath, 'utf8')).toBe(expectedContent);
  });

  it('rejects zero-byte write progress, preserves the old target, and removes the temp file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-zero-progress-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const oldValue = { status: 'old' };
    writeFileSync(filePath, JSON.stringify(oldValue));
    fsPromisesControl.writeHook = fd => {
      Object.defineProperty(fd, 'write', {
        value: async (buffer: Buffer) => ({ bytesWritten: 0, buffer }),
      });
    };

    await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toThrow(
      'Failed to write complete JSON payload',
    );

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(oldValue);
    expect(readdirSync(directory)).toEqual(['state.json']);
  });

  it('propagates FileHandle write failures, preserves the old target, and removes the temp file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-write-error-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const oldValue = { status: 'old' };
    const failure = new Error('temp write failed');
    writeFileSync(filePath, JSON.stringify(oldValue));
    fsPromisesControl.writeHook = fd => {
      Object.defineProperty(fd, 'write', {
        value: async () => { throw failure; },
      });
    };

    await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toBe(failure);

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(oldValue);
    expect(readdirSync(directory)).toEqual(['state.json']);
  });

  it('creates missing parents and publishes owner-only replacement files', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-parent-'));
    directories.push(directory);
    const filePath = join(directory, 'nested', 'state.json');

    await atomicWriteJson(filePath, { status: 'new' });

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ status: 'new' });
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
  });

  it('publishes a normal atomic write under Windows stat semantics', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-win32-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
    try {
      await atomicWriteJson(filePath, { status: 'new' });
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
    }
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ status: 'new' });
  });

  it.each(['hardlink', 'special', 'replacement', 'permissions'])(
    'rejects an untrusted temporary generation (%s) before rename',
    async kind => {
      const directory = mkdtempSync(join(tmpdir(), `atomic-write-${kind}-`));
      directories.push(directory);
      const filePath = join(directory, 'state.json');
      const oldValue = { status: 'old' };
      writeFileSync(filePath, JSON.stringify(oldValue));
      let extraPath: string | undefined;

      fsPromisesControl.writeHook = () => {
        const tempName = readdirSync(directory).find(name => name.startsWith('.state.json.tmp.'));
        if (!tempName) throw new Error('atomic temp generation unavailable');
        const tempPath = join(directory, tempName);
        if (kind === 'hardlink') {
          extraPath = `${tempPath}.link`;
          linkSync(tempPath, extraPath);
        } else if (kind === 'special') {
          unlinkSync(tempPath);
          mkdirSync(tempPath);
        } else if (kind === 'replacement') {
          unlinkSync(tempPath);
          writeFileSync(tempPath, 'attacker replacement');
        } else {
          chmodSync(tempPath, 0o644);
        }
      };

      await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toThrow(
        /private regular single-link|replaced before rename/,
      );

      expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(oldValue);
      if (extraPath !== undefined) rmSync(extraPath, { force: true });
    },
  );

  it('rejects a temp replacement at rename without overwriting the foreign target', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-publication-race-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const oldValue = { status: 'old' };
    writeFileSync(filePath, JSON.stringify(oldValue));
    let raced = false;
    fsPromisesControl.renameHook = async from => {
      if (raced) return;
      raced = true;
      unlinkSync(from.toString());
      writeFileSync(from.toString(), JSON.stringify({ status: 'attacker' }));
    };

    await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toThrow(
      'target was replaced at publication',
    );
    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual({ status: 'attacker' });
    expect(readdirSync(directory)).toEqual(['state.json']);
  });

  it.each(['sync', 'batch'] as const)(
    'rolls back the prior target when %s publication loses its ownership hook',
    kind => {
      const directory = mkdtempSync(join(tmpdir(), `atomic-write-${kind}-boundary-`));
      directories.push(directory);
      const filePath = join(directory, 'state.json');
      writeFileSync(filePath, 'old', 'utf8');
      const hooks = { afterRename: () => { throw new Error('publication fenced'); } };

      if (kind === 'sync') {
        expect(() => atomicWriteFileSync(filePath, 'new', hooks)).toThrow(
          'publication fenced',
        );
      } else {
        expect(() => atomicWriteBatchSync([{ path: filePath, content: 'new' }], hooks)).toThrow(
          'publication fenced',
        );
      }
      expect(readFileSync(filePath, 'utf8')).toBe('old');
      expect(readdirSync(directory)).toEqual(['state.json']);
    },
  );

  it('propagates temp write failures without publishing a target', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-write-error-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const failure = new Error('temp write failed');
    fsPromisesControl.openHook = async () => { throw failure; };

    await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toBe(failure);

    expect(existsSync(filePath)).toBe(false);
    expect(readdirSync(directory)).toEqual([]);
  });

  it('propagates rename failures, preserves the old target, and removes the temp file', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-error-'));
    directories.push(directory);
    const filePath = join(directory, 'state.json');
    const oldValue = { status: 'old' };
    const failure = new Error('rename failed');
    writeFileSync(filePath, JSON.stringify(oldValue));
    fsPromisesControl.renameHook = async () => { throw failure; };

    await expect(atomicWriteJson(filePath, { status: 'new' })).rejects.toBe(failure);

    expect(JSON.parse(readFileSync(filePath, 'utf8'))).toEqual(oldValue);
    expect(readdirSync(directory)).toEqual(['state.json']);
    expect(existsSync(filePath)).toBe(true);
  });

  it('reclaims stale generic lock artifacts under the SQLite guard', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const filePath = join(directory, 'state.json');
    writeFileSync(`${filePath}.mutation.lock`, JSON.stringify({ version: 1, pid: 999999999, processStart: '1', createdAt: new Date().toISOString(), nonce: randomUUID() }));

    expect(withStateFileLockSync(filePath, () => 'written')).toEqual({ acquired: true, value: 'written' });
    expect(existsSync(`${filePath}.mutation.lock`)).toBe(false);
  });

  it('rejects a live lock artifact without an unlocked fallback', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-live-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const filePath = join(directory, 'state.json');
    const processStart = getProcessStartIdentitySync(process.pid);
    if (processStart === null) throw new Error('current process identity unavailable');
    writeFileSync(`${filePath}.mutation.lock`, JSON.stringify({ version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() }));

    expect(withStateFileLockSync(filePath, () => 'written')).toEqual({ acquired: false, value: undefined });
    expect(existsSync(`${filePath}.mutation.lock`)).toBe(true);
  });

  it('reclaims an exact-path lock whose PID has been reused', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-reused-pid-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const lockPath = join(directory, 'last-tool-error.json.lock');
    writeFileSync(lockPath, JSON.stringify({
      version: 1,
      pid: process.pid,
      processStart: 'previous-process-start',
      createdAt: new Date().toISOString(),
      nonce: randomUUID(),
    }));

    expect(withStateFileLockAtPathSync(lockPath, () => 'written')).toEqual({ acquired: true, value: 'written' });
    expect(existsSync(lockPath)).toBe(false);
  });

  it('reclaims a legacy lock when its PID now belongs to a later process', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-legacy-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const lockPath = join(directory, 'last-tool-error.json.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: 1 }));

    expect(withStateFileLockAtPathSync(lockPath, () => 'written')).toEqual({ acquired: true, value: 'written' });
    expect(existsSync(lockPath)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'win32')('rejects a PID reused shortly after a legacy lock timestamp', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-legacy-reused-pid-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const timestamp = Date.now() - 2200;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });

    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      if (typeof child.pid !== 'number') throw new Error('reused PID test child did not receive a PID');
      const lockPath = join(directory, 'last-tool-error.json.lock');
      writeFileSync(lockPath, JSON.stringify({ pid: child.pid, timestamp }));

      expect(withStateFileLockAtPathSync(lockPath, () => 'written', false, 2)).toEqual({ acquired: true, value: 'written' });
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      child.kill();
    }
  });

  it.skipIf(process.platform !== 'linux')('reclaims legacy locks when getconf is unavailable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-no-getconf-'));
    directories.push(directory);
    const lockPath = join(directory, 'last-tool-error.json.lock');
    const stateLockUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'state-lock.mjs')).href;
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      const { withStateFileLockAtPathSync } = await import(process.argv[1]);
      const lockPath = process.argv[2];
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: 1 }));
      const result = withStateFileLockAtPathSync(lockPath, () => 'written', false, 2);
      process.stdout.write(JSON.stringify({ result, lockExists: existsSync(lockPath) }));
    `;

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, stateLockUrl, lockPath], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', OMC_TEST_FLOCK_AVAILABLE: '0', PATH: '' },
    });

    expect(JSON.parse(output)).toEqual({ result: { acquired: true, value: 'written' }, lockExists: false });
  });

  it.skipIf(process.platform !== 'linux')('keeps live legacy owners stable across wall-clock corrections', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-clock-correction-'));
    directories.push(directory);
    const lockPath = join(directory, 'last-tool-error.json.lock');
    const stateLockUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'state-lock.mjs')).href;
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      const lockPath = process.argv[2];
      const realNow = Date.now.bind(Date);
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp: realNow() }));
      Date.now = () => realNow() + 60_000;
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const { withStateFileLockAtPathSync } = await import(process.argv[1]);
      const result = withStateFileLockAtPathSync(lockPath, () => 'written');
      process.stdout.write(JSON.stringify({ result, lockExists: existsSync(lockPath) }));
    `;

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, stateLockUrl, lockPath], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', OMC_TEST_FLOCK_AVAILABLE: '0' },
    });

    expect(JSON.parse(output)).toEqual({ result: { acquired: false }, lockExists: true });
  });

  it.skipIf(process.platform !== 'linux')('bounds Windows process-start probes by the supplied timeout', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-process-probe-timeout-'));
    directories.push(directory);
    const powershell = join(directory, 'powershell');
    const stateLockUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'state-lock.mjs')).href;
    writeFileSync(powershell, '#!/bin/sh\nwhile :; do :; done\n');
    chmodSync(powershell, 0o755);
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      const { processStartIdentity } = await import(process.argv[1]);
      const startedAt = Date.now();
      const identity = processStartIdentity(process.pid, 75);
      process.stdout.write(JSON.stringify({ identity, elapsedMs: Date.now() - startedAt }));
    `;

    // The timeout below is only a hang guard for an unbounded probe. It covers Node startup and module import, so it is
    // generous; the bound under test is measured inside the child, after the import, by elapsedMs.
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, stateLockUrl], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', PATH: directory },
      timeout: 10_000,
    });

    expect(JSON.parse(output)).toMatchObject({ identity: null });
    expect(JSON.parse(output).elapsedMs).toBeLessThan(500);
  });

  it.skipIf(process.platform !== 'linux')('shares one deadline across Windows lock-owner probes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-shared-probe-deadline-'));
    directories.push(directory);
    const lockPath = join(directory, 'last-tool-error.json.lock');
    const stateLockUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'state-lock.mjs')).href;
    writeFileSync(lockPath, JSON.stringify({
      version: 1,
      pid: process.pid,
      processStart: 'ticks:638933184000000001',
      createdAt: new Date().toISOString(),
      nonce: '123e4567-e89b-12d3-a456-426614174000',
    }));
    const script = `
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      process.env.NODE_ENV = 'test';
      process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
      const { acquireStateFileLockAtPathSync, getStateFileLockFailureKind } = await import(process.argv[1]);
      let nowMs = 0;
      const probeTimeouts = [];
      const testHooks = {
        nowMs: () => nowMs,
        processStartIdentity(_pid, timeoutMs) {
          probeTimeouts.push(timeoutMs);
          if (probeTimeouts.length === 1) {
            nowMs += 250;
            return 'ticks:638933184000000001';
          }
          return timeoutMs >= 250 ? 'ticks:638933184000000001' : null;
        },
      };
      const lock = acquireStateFileLockAtPathSync(process.argv[2], 1, true, false, 300, 300, Infinity, testHooks);
      process.stdout.write(JSON.stringify({ lockAcquired: Boolean(lock), failure: getStateFileLockFailureKind(), probeTimeouts }));
    `;

    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script, stateLockUrl, lockPath], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test' },
      timeout: 1500,
    });
    const result = JSON.parse(output) as { lockAcquired: boolean; failure: string; probeTimeouts: number[] };

    expect(result.lockAcquired).toBe(false);
    expect(result.failure).toBe('unverifiable');
    expect(result.probeTimeouts).toEqual([300, 50]);
  });

  it('bounds SQLite lock contention by the caller-provided busy timeout', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-sqlite-timeout-'));
    directories.push(directory);
    const stateDirectory = join(directory, 'state');
    mkdirSync(stateDirectory);
    const lockPath = join(stateDirectory, 'last-tool-error.json.lock');
    const databasePath = join(stateDirectory, '.state-mutation-locks.db');
    const script = `
      import Database from 'better-sqlite3';
      const database = new Database(process.argv[1]);
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
      database.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      process.stdin.once('end', () => { database.exec('ROLLBACK'); database.close(); });
      process.stdin.resume();
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', script, databasePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let ready = false;
    const readyPromise = new Promise<void>((resolve, reject) => {
      holder.stdout?.on('data', chunk => {
        if (String(chunk).includes('locked')) {
          ready = true;
          resolve();
        }
      });
      holder.stderr?.on('data', chunk => {
        if (!ready) reject(new Error(String(chunk)));
      });
      holder.once('error', reject);
      holder.once('exit', code => {
        if (!ready) reject(new Error(`SQLite lock holder exited before acquiring its transaction (${code})`));
      });
    });

    try {
      await readyPromise;
      const startedAt = performance.now();
      const lock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, SQLITE_CONTENTION_BUSY_TIMEOUT_MS);
      const elapsedMs = performance.now() - startedAt;
      expect(lock).toBeNull();
      expect(elapsedMs).toBeGreaterThanOrEqual(SQLITE_CONTENTION_MIN_WAIT_MS);
      expect(elapsedMs).toBeLessThan(SQLITE_CONTENTION_BUSY_TIMEOUT_MS + SQLITE_CONTENTION_RUNNER_MARGIN_MS);
      expect(getStateFileLockFailureKind()).toBe('contention');
    } finally {
      holder.stdin?.end();
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise<void>(resolve => holder.once('exit', () => resolve()));
      }
    }
  });

  it('retries an early SQLite BUSY from lock database setup but not one that waited out the busy timeout', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-sqlite-early-busy-'));
    directories.push(directory);
    const stateLockUrl = pathToFileURL(join(__dirname, '..', '..', '..', 'scripts', 'lib', 'state-lock.mjs')).href;
    // Concurrent first-time setup of the lock database can make journal_mode
    // return SQLITE_BUSY without SQLite ever running the busy handler.
    const script = `
      import { createRequire } from 'node:module';
      const Database = createRequire(process.argv[1])('better-sqlite3');
      const busyDelayMs = Number(process.argv[3]);
      const pragma = Database.prototype.pragma;
      let journalModeCalls = 0;
      Database.prototype.pragma = function (source, ...rest) {
        if (source === 'journal_mode = WAL' && ++journalModeCalls === 1) {
          if (busyDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, busyDelayMs);
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        }
        return pragma.call(this, source, ...rest);
      };
      const { acquireStateFileLockAtPathSync, getStateFileLockFailureKind, releaseStateFileLockSync } = await import(process.argv[1]);
      const lock = acquireStateFileLockAtPathSync(process.argv[2], Number(process.argv[4]), true, false, Number(process.argv[5]));
      const failure = getStateFileLockFailureKind();
      if (lock) releaseStateFileLockSync(lock);
      process.stdout.write(JSON.stringify({ lockAcquired: Boolean(lock), failure, journalModeCalls }));
    `;
    const run = (busyDelayMs: number, name: string, attempts = 2, busyTimeoutMs = SQLITE_CONTENTION_BUSY_TIMEOUT_MS) => JSON.parse(execFileSync(
      process.execPath,
      ['--input-type=module', '-e', script, stateLockUrl, join(directory, name), String(busyDelayMs), String(attempts), String(busyTimeoutMs)],
      { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } },
    ));

    expect(run(0, 'early-busy.json.lock', 2, SQLITE_EARLY_BUSY_RETRY_TIMEOUT_MS)).toEqual({ lockAcquired: true, failure: null, journalModeCalls: 2 });
    expect(run(SQLITE_CONTENTION_BUSY_TIMEOUT_MS + 25, 'timed-out-busy.json.lock'))
      .toEqual({ lockAcquired: false, failure: 'contention', journalModeCalls: 1 });
    expect(run(0, 'last-attempt-busy.json.lock', 1, SQLITE_EARLY_BUSY_RETRY_TIMEOUT_MS))
      .toEqual({ lockAcquired: false, failure: 'contention', journalModeCalls: 1 });
  });

  it('recovers SQLite lock release after contention', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-release-contention-'));
    directories.push(directory);
    const stateDirectory = join(directory, 'state');
    mkdirSync(stateDirectory);
    const lockPath = join(stateDirectory, 'last-tool-error.json.lock');
    const contendedLockPath = join(stateDirectory, 'other-state.json.lock');
    const databasePath = join(stateDirectory, '.state-mutation-locks.db');
    const heldLock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 75);
    expect(heldLock).not.toBeNull();
    const script = `
      import Database from 'better-sqlite3';
      const database = new Database(process.argv[1]);
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
      database.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      process.stdin.once('end', () => { database.exec('ROLLBACK'); database.close(); });
      process.stdin.resume();
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', script, databasePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let releaseAttempted = false;
    let ready = false;
    const readyPromise = new Promise<void>((resolve, reject) => {
      holder.stdout?.on('data', chunk => {
        if (String(chunk).includes('locked')) {
          ready = true;
          resolve();
        }
      });
      holder.stderr?.on('data', chunk => {
        if (!ready) reject(new Error(String(chunk)));
      });
      holder.once('error', reject);
      holder.once('exit', code => {
        if (!ready) reject(new Error(`SQLite lock holder exited before acquiring its transaction (${code})`));
      });
    });

    try {
      await readyPromise;
      const startedAt = performance.now();
      const lock = acquireStateFileLockAtPathSync(contendedLockPath, 1, true, false, SQLITE_CONTENTION_BUSY_TIMEOUT_MS);
      const elapsedMs = performance.now() - startedAt;
      expect(lock).toBeNull();
      expect(elapsedMs).toBeGreaterThanOrEqual(SQLITE_CONTENTION_MIN_WAIT_MS);
      expect(elapsedMs).toBeLessThan(SQLITE_CONTENTION_BUSY_TIMEOUT_MS + SQLITE_CONTENTION_RUNNER_MARGIN_MS);
      expect(getStateFileLockFailureKind()).toBe('contention');
      releaseAttempted = true;
      expect(releaseStateFileLockSync(heldLock)).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      holder.stdin?.end();
      if (holder.exitCode === null && holder.signalCode === null) {
        await new Promise<void>(resolve => holder.once('exit', () => resolve()));
      }
      if (existsSync(lockPath)) {
        if (releaseAttempted) {
          const recoveredLock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 75);
          if (recoveredLock) releaseStateFileLockSync(recoveredLock);
        } else {
          releaseStateFileLockSync(heldLock);
        }
      }
    }

    const recoveredLock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 75);
    expect(recoveredLock).not.toBeNull();
    expect(releaseStateFileLockSync(recoveredLock)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('shares the operation deadline with SQLite lock release', async () => {
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'atomic-write-lock-shared-deadline-')));
    directories.push(directory);
    const stateDirectory = join(directory, 'state');
    mkdirSync(stateDirectory);
    const lockPath = join(stateDirectory, 'last-tool-error.json.lock');
    const databasePath = join(stateDirectory, '.state-mutation-locks.db');
    const readyPath = join(directory, 'holder-ready');
    const startPath = join(directory, 'holder-start');
    const lockedPath = join(directory, 'holder-locked');
    const stopPath = join(directory, 'holder-stop');
    // The holder loads the database and reports ready before the lock is taken. It begins its write transaction only once
    // the callback writes startPath, and keeps it until the test writes stopPath, after the release under test has run.
    // The holder exits on its own after 60 s, so it cannot outlive a failed run.
    const holderScript = `
      import Database from 'better-sqlite3';
      import { existsSync, writeFileSync } from 'node:fs';
      const [databasePath, readyPath, startPath, lockedPath, stopPath] = process.argv.slice(1);
      const waitCell = new Int32Array(new SharedArrayBuffer(4));
      const giveUpAt = Date.now() + 60_000;
      const database = new Database(databasePath);
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
      writeFileSync(readyPath, 'ready');
      while (!existsSync(startPath) && !existsSync(stopPath) && Date.now() < giveUpAt) Atomics.wait(waitCell, 0, 0, 2);
      if (existsSync(startPath) && !existsSync(stopPath)) {
        database.exec('BEGIN IMMEDIATE');
        writeFileSync(lockedPath, 'locked');
        while (!existsSync(stopPath) && Date.now() < giveUpAt) Atomics.wait(waitCell, 0, 0, 2);
        database.exec('ROLLBACK');
      }
      database.close();
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', holderScript, databasePath, readyPath, startPath, lockedPath, stopPath], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const exited = new Promise<void>(resolve => holder.once('exit', () => resolve()));
    const waitCell = new Int32Array(new SharedArrayBuffer(4));

    try {
      const readyDeadline = Date.now() + 20_000;
      while (!existsSync(readyPath)) {
        if (holder.exitCode !== null || holder.signalCode !== null || Date.now() > readyDeadline) {
          throw new Error('the SQLite lock holder did not load its database');
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      // The clock starts once the holder is ready, so process start-up and module loading are not measured.
      const startedAt = Date.now();
      const result = withStateFileLockAtPathSync(lockPath, () => {
        writeFileSync(startPath, 'start');
        const lockedDeadline = Date.now() + 5_000;
        while (!existsSync(lockedPath) && Date.now() < lockedDeadline) Atomics.wait(waitCell, 0, 0, 2);
        expect(existsSync(lockedPath)).toBe(true);
        return 'written';
      }, false, 1, 1000, 1000, 300);
      const elapsedMs = Date.now() - startedAt;

      // The holder keeps its transaction until after the release, so only the shared deadline ends the release wait:
      // a release that waited out its own 1000 ms busy timeout would exceed the bound below.
      expect(result).toEqual({ acquired: false, value: undefined, callbackRan: true });
      expect(getStateFileLockFailureKind()).toBe('contention');
      expect(existsSync(lockPath)).toBe(true);
      expect(elapsedMs).toBeLessThan(600);
    } finally {
      // Written on every path, including a failed check, so the holder always ends and releases the database.
      writeFileSync(stopPath, 'stop');
      const killTimer = setTimeout(() => holder.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(killTimer);
      if (existsSync(lockPath)) {
        const retainedLock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 100);
        if (retainedLock) releaseStateFileLockSync(retainedLock);
      }
    }
  });

  it('keeps a live legacy owner lock after thirty seconds', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-legacy-live-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const lockPath = join(directory, 'last-tool-error.json.lock');
    const timestamp = Date.now() + 10_000;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, timestamp }));
    vi.useFakeTimers();
    vi.setSystemTime(timestamp + 31_000);

    try {
      expect(withStateFileLockAtPathSync(lockPath, () => 'must not run', false, 1)).toEqual({ acquired: false, value: undefined });
      expect(getStateFileLockFailureKind()).toBe('contention');
      expect(existsSync(lockPath)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports malformed exact-path lock metadata as unverifiable', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-malformed-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const lockPath = join(directory, 'last-tool-error.json.lock');
    writeFileSync(lockPath, 'not-json');

    expect(withStateFileLockAtPathSync(lockPath, () => 'must not run')).toEqual({ acquired: false, value: undefined });
    expect(getStateFileLockFailureKind()).toBe('unverifiable');
    expect(existsSync(lockPath)).toBe(true);
  });

  it('marks a callback as already run when lock release fails', () => {
    const directory = mkdtempSync(join(tmpdir(), 'atomic-write-lock-release-'));
    directories.push(directory);
    process.env.NODE_ENV = 'test';
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
    const lockPath = join(directory, 'last-tool-error.json.lock');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let callbackCalls = 0;

    try {
      const result = withStateFileLockAtPathSync(lockPath, () => {
        callbackCalls += 1;
        writeFileSync(lockPath, JSON.stringify({
          version: 1,
          pid: process.pid,
          processStart: 'replacement-owner',
          createdAt: new Date().toISOString(),
          nonce: randomUUID(),
        }));
      });

      expect(result).toEqual({ acquired: false, value: undefined, callbackRan: true });
      expect(callbackCalls).toBe(1);
      expect(getStateFileLockFailureKind()).toBe('unverifiable');
    } finally {
      errorSpy.mockRestore();
    }
  });
});

function userFileSnapshot(filePath: string) {
  const fd = openSync(filePath, 'r');
  try {
    const stats = fstatSync(fd, { bigint: true });
    return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

describe('atomicReplaceUserFileSync', () => {
  const directories: string[] = [];

  afterEach(() => {
    fsSyncControl.accessDenied = false;
    fsSyncControl.renameBusy = false;
    fsSyncControl.failNextWrite = false;
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  const makeDirectory = (name: string): string => {
    const directory = mkdtempSync(join(tmpdir(), `atomic-replace-${name}-`));
    directories.push(directory);
    return directory;
  };

  const leftovers = (directory: string): string[] =>
    readdirSync(directory).filter(name => name.includes('.tmp.') || name.includes('.rollback.'));

  it('keeps the mode of the replaced file and writes the new content', () => {
    const directory = makeDirectory('mode');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    chmodSync(filePath, 0o644);
    const expected = userFileSnapshot(filePath);

    atomicReplaceUserFileSync(filePath, 'new\n', expected);

    expect(readFileSync(filePath, 'utf8')).toBe('new\n');
    expect(statSync(filePath).mode & 0o777).toBe(0o644);
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses a target with other hard links and leaves both names unchanged', () => {
    const directory = makeDirectory('nlink');
    const filePath = join(directory, 'a.ts');
    const other = join(directory, 'b.ts');
    writeFileSync(filePath, 'old\n');
    linkSync(filePath, other);
    const expected = userFileSnapshot(filePath);

    expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow(/hard links/);

    expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    expect(readFileSync(other, 'utf8')).toBe('old\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses a target replaced after it was read, before anything is written', () => {
    const directory = makeDirectory('replaced');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    // Keep the old inode alive so the replacement cannot reuse its number.
    const keep = openSync(filePath, 'r');
    try {
      unlinkSync(filePath);
      writeFileSync(filePath, 'foreign\n');
      expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow('target was replaced');
    } finally {
      closeSync(keep);
    }

    expect(readFileSync(filePath, 'utf8')).toBe('foreign\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses a target replaced after the checks, at the rename boundary', () => {
    const directory = makeDirectory('recheck');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);

    expect(() =>
      atomicReplaceUserFileSync(filePath, 'new\n', expected, {
        beforeTargetRecheck: () => {
          unlinkSync(filePath);
          writeFileSync(filePath, 'foreign\n');
        },
      }),
    ).toThrow('target was replaced');

    expect(readFileSync(filePath, 'utf8')).toBe('foreign\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it('refuses a target whose content changed after it was read', () => {
    const directory = makeDirectory('modified');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    writeFileSync(filePath, 'changed by another writer\n');
    // Force a different mtime so the check cannot pass by timing luck.
    const later = new Date(Date.now() + 5000);
    utimesSync(filePath, later, later);

    expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow('modified after it was read');
    expect(readFileSync(filePath, 'utf8')).toBe('changed by another writer\n');
  });

  it('refuses a target without write access, even when the process may write anyway', () => {
    const directory = makeDirectory('access');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    fsSyncControl.accessDenied = true;

    expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow('target is not writable');

    fsSyncControl.accessDenied = false;
    expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    expect(leftovers(directory)).toEqual([]);
  });

  const withPlatform = <T>(platform: string, run: () => T): T => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    try {
      return run();
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
    }
  };

  it('writes in place on Windows when the rename is refused, and reports the fallback', () => {
    const directory = makeDirectory('fallback');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    fsSyncControl.renameBusy = true;

    const result = withPlatform('win32', () => atomicReplaceUserFileSync(filePath, 'new\n', expected));

    expect(result).toEqual({ fallback: true });
    expect(readFileSync(filePath, 'utf8')).toBe('new\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it('restores the previous content when the in-place write fails on Windows', () => {
    const directory = makeDirectory('restore');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    fsSyncControl.renameBusy = true;

    expect(() =>
      withPlatform('win32', () =>
        atomicReplaceUserFileSync(filePath, 'new\n', expected, {
          // Runs after the temporary file is written, so the next write is the in-place one.
          beforeTargetRecheck: () => {
            fsSyncControl.failNextWrite = true;
          },
        }),
      ),
    ).toThrow('EIO');

    expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it('does not fall back outside Windows: a refused rename throws and leaves the file unchanged', () => {
    const directory = makeDirectory('no-fallback');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    const expected = userFileSnapshot(filePath);
    fsSyncControl.renameBusy = true;

    expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow('EBUSY');

    expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    expect(leftovers(directory)).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)('refuses a read-only file in a writable directory', () => {
    const directory = makeDirectory('readonly');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    chmodSync(filePath, 0o444);
    const expected = userFileSnapshot(filePath);

    try {
      expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow('target is not writable');
      expect(readFileSync(filePath, 'utf8')).toBe('old\n');
    } finally {
      chmodSync(filePath, 0o644);
    }
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('writes a writable file in place when its directory refuses a temporary file and allowInPlace is set', () => {
    const directory = makeDirectory('readonly-dir');
    const filePath = join(directory, 'a.ts');
    writeFileSync(filePath, 'old\n');
    chmodSync(filePath, 0o644);
    const expected = userFileSnapshot(filePath);
    chmodSync(directory, 0o555);

    try {
      expect(() => atomicReplaceUserFileSync(filePath, 'new\n', expected)).toThrow(/EACCES|EPERM/);
      expect(readFileSync(filePath, 'utf8')).toBe('old\n');

      expect(atomicReplaceUserFileSync(filePath, 'new\n', expected, undefined, { allowInPlace: true })).toEqual({ fallback: true });
      expect(readFileSync(filePath, 'utf8')).toBe('new\n');
      expect(statSync(filePath).mode & 0o777).toBe(0o644);
    } finally {
      chmodSync(directory, 0o755);
    }
  });
});

describe('sameFileIdentity (BigInt file ids)', () => {
  // Real NTFS file ids observed on one volume: sequence 75, MFT index 0x...06 and
  // 0x...08. Both round to the same Number, so a Number comparison merges them.
  const dev = 312828405n;
  const low = 21110623256064774n;
  const high = 21110623256064776n;

  it('keeps ids beyond 2^53 that differ only in their low bits distinct', () => {
    expect(Number(low)).toBe(Number(high));
    expect(sameFileIdentity({ dev, ino: low }, { dev, ino: high })).toBe(false);
  });

  it('matches equal ids beyond 2^53', () => {
    expect(sameFileIdentity({ dev, ino: high }, { dev, ino: high })).toBe(true);
  });

  it('normalizes Number and BigInt stats without losing exact ids', () => {
    expect(fileIdentityOf({ dev: 7, ino: 9 })).toEqual({ dev: 7n, ino: 9n });
    expect(fileIdentityOf({ dev, ino: low })).toEqual({ dev, ino: low });
  });

  it('keeps the #4156 zero-dev tolerance on win32 only', () => {
    const originalPlatform = process.platform;
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
      expect(sameFileIdentity({ dev: 0n, ino: high }, { dev, ino: high })).toBe(true);
      expect(sameFileIdentity({ dev: 0n, ino: low }, { dev, ino: high })).toBe(false);
      Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
      expect(sameFileIdentity({ dev: 0n, ino: high }, { dev, ino: high })).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
    }
  });
});

describe('state mutation lock review fixes (SQLite backend)', () => {
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  function stateDirectoryFor(name: string): string {
    const directory = mkdtempSync(join(tmpdir(), `atomic-write-lock-${name}-`));
    directories.push(directory);
    const stateDirectory = join(directory, 'state');
    mkdirSync(stateDirectory);
    return stateDirectory;
  }

  // Holds a SQLite write transaction in a child process for holdMs, then rolls it back.
  function holdWriteTransaction(databasePath: string, holdMs: number): { ready: Promise<void>; exited: Promise<void> } {
    const script = `
      import Database from 'better-sqlite3';
      const database = new Database(process.argv[1]);
      database.pragma('journal_mode = WAL');
      database.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
      database.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked\\n');
      setTimeout(() => { database.exec('ROLLBACK'); database.close(); }, Number(process.argv[2]));
    `;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', script, databasePath, String(holdMs)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const ready = new Promise<void>((resolve, reject) => {
      holder.stdout?.on('data', chunk => {
        if (String(chunk).includes('locked')) resolve();
      });
      holder.stderr?.on('data', chunk => reject(new Error(String(chunk))));
      holder.once('error', reject);
      holder.once('exit', code => reject(new Error(`SQLite lock holder exited before locking (${code})`)));
    });
    const exited = new Promise<void>(resolve => holder.once('exit', () => resolve()));
    return { ready, exited };
  }

  it('drops this process row when the owner file is removed during the callback', () => {
    const stateDirectory = stateDirectoryFor('release-absent');
    const lockPath = join(stateDirectory, 'last-tool-error.json.lock');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const result = withStateFileLockAtPathSync(lockPath, () => {
        unlinkSync(lockPath);
        return 'ran';
      });

      expect(result).toEqual({ acquired: false, value: undefined, callbackRan: true });
      expect(getStateFileLockFailureKind()).toBe('unverifiable');
      expect(getStateFileLockFailureMessage()).toContain('owner metadata changed or disappeared');
      const next = acquireStateFileLockAtPathSync(lockPath, 2, true, false, 100, 500, 500);
      expect(next).not.toBeNull();
      expect(releaseStateFileLockSync(next)).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refreshes the budgets of a retained SQLite lock so its recovery release waits for the caller budget', async () => {
    const stateDirectory = stateDirectoryFor('retained-budget');
    const lockPath = join(stateDirectory, 'retained.json.lock');
    const databasePath = join(stateDirectory, '.state-mutation-locks.db');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const held = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 1000, 3000, 50);
      expect(held).not.toBeNull();
      const longHolder = holdWriteTransaction(databasePath, 600);
      await longHolder.ready;
      expect(releaseStateFileLockSync(held)).toBe(false);
      await longHolder.exited;

      // Outlasts the 50 ms budget of the first acquisition: a release that kept that budget gets busy_timeout = 0 and fails.
      const secondHolder = holdWriteTransaction(databasePath, 300);
      await secondHolder.ready;
      const recovered = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 1000, 3000, Infinity);
      expect(recovered).toBe(held);
      expect(releaseStateFileLockSync(recovered)).toBe(true);
      await secondHolder.exited;
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('refuses a SQLite database path that is a symlink instead of writing through it', () => {
    const stateDirectory = stateDirectoryFor('symlink-db');
    const lockPath = join(stateDirectory, 'last-tool-error.json.lock');
    const victimPath = join(stateDirectory, '..', 'victim.txt');
    writeFileSync(victimPath, '');
    symlinkSync(victimPath, join(stateDirectory, '.state-mutation-locks.db'));

    const lock = acquireStateFileLockAtPathSync(lockPath, 1, true, false, 200);

    expect(lock).toBeNull();
    expect(getStateFileLockFailureKind()).toBe('unverifiable');
    // A sidecar refusal records no backend error, so it is not the poisoned-backend path.
    expect(getStateFileLockDiagnostic()).toBeNull();
    expect(readFileSync(victimPath).length).toBe(0);
  });

  it('limits a non-binding database open error to the acquisition that hit it', () => {
    const poisonedStateDirectory = stateDirectoryFor('poison-open');
    const healthyStateDirectory = stateDirectoryFor('poison-healthy');
    writeFileSync(join(poisonedStateDirectory, '.state-mutation-locks.db'), 'not a sqlite db');

    // The acquisition that hits the open error falls back to the file lock.
    const poisoned = acquireStateFileLockAtPathSync(join(poisonedStateDirectory, 'a.lock'), 1, true, false, 200);
    expect(poisoned).not.toBeNull();
    expect(getStateFileLockDiagnostic()).toContain('SQLite backend initialization failed');
    expect(releaseStateFileLockSync(poisoned)).toBe(true);

    // A later acquisition in this process uses SQLite again: the error is not process-wide.
    const healthy = acquireStateFileLockAtPathSync(join(healthyStateDirectory, 'b.lock'), 1, true, false, 200);
    expect(healthy).not.toBeNull();
    expect(getStateFileLockDiagnostic()).toBeNull();
    expect(existsSync(join(healthyStateDirectory, '.state-mutation-locks.db'))).toBe(true);
    expect(releaseStateFileLockSync(healthy)).toBe(true);
  });
});
