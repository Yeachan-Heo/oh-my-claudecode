/**
 * Regression test for state-lock owner publication on a file system without hard links
 * (DrvFs, exFAT, some network shares). There linkSync fails with ENOTSUP, and the lock
 * must still be taken through an exclusive open of the lock path. A live holder must
 * make the next attempt report contention, not an unverifiable lock.
 */

import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn, type ChildProcess } from 'child_process';
import { pathToFileURL } from 'url';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';

const linkFault = vi.hoisted(() => {
  const state = {
    enabled: false,
    // A file to remove as soon as the read of it, which is the next one, completes; and the descriptor of that read.
    vanishAfterRead: null as string | null,
    vanishingFd: null as number | null,
  };
  const withLinkFault = async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const realLinkSync = actual.linkSync as (existing: string, path: string) => void;
    const realOpenSync = actual.openSync as (path: string, ...rest: unknown[]) => number;
    const realCloseSync = actual.closeSync as (fd: number) => void;
    const realUnlinkSync = actual.unlinkSync as (path: string) => void;
    return {
      ...actual,
      linkSync: (existing: string, path: string) => {
        if (state.enabled) {
          throw Object.assign(new Error(`ENOTSUP: operation not supported, link '${path}'`), { code: 'ENOTSUP' });
        }
        return realLinkSync(existing, path);
      },
      openSync: (path: string, ...rest: unknown[]) => {
        const fd = realOpenSync(path, ...rest);
        if (path === state.vanishAfterRead) state.vanishingFd = fd;
        return fd;
      },
      closeSync: (fd: number) => {
        realCloseSync(fd);
        if (fd !== state.vanishingFd) return;
        const path = state.vanishAfterRead;
        state.vanishingFd = null;
        state.vanishAfterRead = null;
        if (path !== null) realUnlinkSync(path);
      },
    };
  };
  return { state, withLinkFault };
});

vi.mock('fs', linkFault.withLinkFault);
vi.mock('node:fs', linkFault.withLinkFault);

interface StateLockModule {
  acquireStateFileLockAtPathSync(path: string, attempts?: number): object | null;
  releaseStateFileLockSync(lock: object): boolean;
  getStateFileLockFailureKind(): string | null;
  getStateFileLockFailureMessage(): string;
}

const STATE_LOCK_PATH = pathToFileURL(join(import.meta.dirname, '../../scripts/lib/state-lock.mjs')).href;

// A separate process that holds the lock with hard links working, so only the contender
// in this test process runs with linkSync refused.
const HOLDER_SCRIPT = `
const [moduleUrl, target] = process.argv.slice(1);
const lib = await import(moduleUrl);
const lock = lib.acquireStateFileLockAtPathSync(target, 1);
if (!lock) { console.log('NOT_ACQUIRED'); process.exit(3); }
console.log('HELD');
process.stdin.once('data', () => {
  lib.releaseStateFileLockSync(lock);
  console.log('RELEASED');
  process.exit(0);
});
`;

function startHolder(target: string) {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--input-type=module', '-e', HOLDER_SCRIPT, STATE_LOCK_PATH, target],
    { env: { ...process.env, OMC_TEST_FLOCK_AVAILABLE: '0' } },
  );
  let output = '';
  const held = new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk) => {
      output += chunk;
      if (output.includes('HELD')) resolve();
    });
    child.on('exit', () => reject(new Error(`holder exited before it held the lock: ${output}`)));
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, held, exited };
}

let tmpRoot: string;
let lib: StateLockModule;
let savedFlockOverride: string | undefined;

beforeAll(async () => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'omc-lock-nohardlink-'));
  savedFlockOverride = process.env.OMC_TEST_FLOCK_AVAILABLE;
  process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
  lib = await import(STATE_LOCK_PATH);
});

afterAll(() => {
  if (savedFlockOverride === undefined) delete process.env.OMC_TEST_FLOCK_AVAILABLE;
  else process.env.OMC_TEST_FLOCK_AVAILABLE = savedFlockOverride;
  linkFault.state.enabled = false;
  rmSync(tmpRoot, { recursive: true, force: true });
});

// Removes the empty lock publication a moment after the contender has started retrying.
// It reports READY before arming the timer, so a cold process start never runs inside
// the lock artifact's freshness window.
const RELEASE_SCRIPT = `
const { unlinkSync } = require('fs');
const lockPath = process.argv[1];
process.stdin.once('data', () => setTimeout(() => {
  unlinkSync(lockPath);
  process.exit(0);
}, 100));
console.log('READY');
`;

function startReleaser(target: string) {
  const child: ChildProcess = spawn(
    process.execPath,
    ['-e', RELEASE_SCRIPT, target],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  let output = '';
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk) => {
      output += chunk;
      if (output.includes('READY')) resolve();
    });
    child.on('exit', () => reject(new Error(`releaser exited before it was ready: ${output}`)));
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, ready, exited };
}

type Backend = 'owner-file' | 'sqlite';

function selectBackend(backend: Backend) {
  if (backend === 'owner-file') process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
  else delete process.env.OMC_TEST_FLOCK_AVAILABLE;
}

describe.each(['owner-file', 'sqlite'] as Backend[])('empty lock file on the %s backend', (backend) => {
  beforeEach(() => {
    selectBackend(backend);
    linkFault.state.enabled = true;
  });

  afterEach(() => {
    linkFault.state.enabled = false;
    linkFault.state.vanishAfterRead = null;
    process.env.OMC_TEST_FLOCK_AVAILABLE = '0';
  });

  it('retries a fresh empty lock file and takes the lock once it is released', async () => {
    const lockPath = join(tmpRoot, `${backend}-fresh.json.mutation.lock`);
    const releaser = startReleaser(lockPath);
    await releaser.ready;

    // Stamp the fresh empty publication only once the releaser is running, so its
    // unlink cannot be delayed past the freshness window by a cold process start.
    writeFileSync(lockPath, '');
    releaser.child.stdin?.write('release\n');

    const lock = lib.acquireStateFileLockAtPathSync(lockPath, 1000);
    expect(lock, 'a fresh empty publication is held, then free after its release').not.toBeNull();
    expect(await releaser.exited).toBe(0);
    expect(lib.releaseStateFileLockSync(lock!)).toBe(true);
  }, 30_000);

  it('takes the lock when the empty lock file is removed right after it was read', () => {
    const lockPath = join(tmpRoot, `${backend}-vanished.json.mutation.lock`);
    writeFileSync(lockPath, '');
    linkFault.state.vanishAfterRead = lockPath;

    const lock = lib.acquireStateFileLockAtPathSync(lockPath, 3);
    expect(linkFault.state.vanishAfterRead, 'the file was read and then removed').toBeNull();
    expect(lock, 'a lock file that is gone is free, not unverifiable').not.toBeNull();
    expect(lib.getStateFileLockFailureKind()).toBeNull();
    expect(lib.releaseStateFileLockSync(lock!)).toBe(true);
  });

  it('refuses a stale empty lock file with its path and leaves it in place', () => {
    const lockPath = join(tmpRoot, `${backend}-stale.json.mutation.lock`);
    writeFileSync(lockPath, '');
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(lockPath, longAgo, longAgo);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const lock = lib.acquireStateFileLockAtPathSync(lockPath, 3);
    expect(lock).toBeNull();
    expect(lib.getStateFileLockFailureKind()).toBe('unverifiable');
    expect(lib.getStateFileLockFailureMessage()).toContain(lockPath);
    expect(errors).toHaveBeenCalledWith(expect.stringContaining(lockPath));
    expect(existsSync(lockPath), 'a stale empty file is not reclaimed automatically').toBe(true);
    errors.mockRestore();
  });
});

describe('state lock on a file system without hard links', () => {
  it('takes a free lock, reports a held one as contention, and takes it again after release', async () => {
    const target = join(tmpRoot, 'state.json');
    linkFault.state.enabled = true;

    const first = lib.acquireStateFileLockAtPathSync(`${target}.mutation.lock`, 1);
    expect(first, 'a free lock is acquired without hard links').not.toBeNull();
    expect(lib.releaseStateFileLockSync(first!)).toBe(true);

    const holder = startHolder(`${target}.mutation.lock`);
    await holder.held;

    const second = lib.acquireStateFileLockAtPathSync(`${target}.mutation.lock`, 1);
    expect(second).toBeNull();
    expect(lib.getStateFileLockFailureKind(), 'a live holder is contention, not unverifiable').toBe('contention');

    holder.child.stdin?.write('release\n');
    expect(await holder.exited).toBe(0);

    const third = lib.acquireStateFileLockAtPathSync(`${target}.mutation.lock`, 1);
    expect(third, 'the lock is taken again after the holder releases it').not.toBeNull();
    expect(lib.releaseStateFileLockSync(third!)).toBe(true);
    linkFault.state.enabled = false;
  }, 30_000);
});
