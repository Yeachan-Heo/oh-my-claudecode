/**
 * Regression test for state-lock owner publication on a file system without hard links
 * (DrvFs, exFAT, some network shares). There linkSync fails with ENOTSUP, and the lock
 * must still be taken through an exclusive open of the lock path. A live holder must
 * make the next attempt report contention, not an unverifiable lock.
 */

import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { spawn, type ChildProcess } from 'child_process';
import { pathToFileURL } from 'url';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

const linkFault = vi.hoisted(() => {
  const state = { enabled: false };
  const withLinkFault = async (importOriginal: () => Promise<Record<string, unknown>>) => {
    const actual = await importOriginal();
    const realLinkSync = actual.linkSync as (existing: string, path: string) => void;
    return {
      ...actual,
      linkSync: (existing: string, path: string) => {
        if (state.enabled) {
          throw Object.assign(new Error(`ENOTSUP: operation not supported, link '${path}'`), { code: 'ENOTSUP' });
        }
        return realLinkSync(existing, path);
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
