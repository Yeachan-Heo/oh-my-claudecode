import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PANE_INPUT_BUSY,
  readPaneInputRecord,
  withPaneInputLock,
  writePaneInputRecord,
  type PaneInputRecord,
} from '../pane-input-lock.js';
import type { TmuxServerIdentity } from '../types.js';

const lockFault = vi.hoisted(() => ({ error: null as Error | null }));

// Makes the next lock attempt fail before it starts, as a lock that cannot be taken does.
vi.mock('../process-identity-lock.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../process-identity-lock.js')>();
  return {
    ...actual,
    withProcessIdentityFileLock: (...args: Parameters<typeof actual.withProcessIdentityFileLock>) => {
      if (lockFault.error !== null) {
        const error = lockFault.error;
        lockFault.error = null;
        return Promise.reject(error);
      }
      return actual.withProcessIdentityFileLock(...args);
    },
  };
});

const SOCKET = '/tmp/omc-pane-input-test/default';

function identity(serverPid = 4242): TmuxServerIdentity {
  return { socket_path: SOCKET, server_pid: serverPid, process_started_at: 'Thu Dec 31 05:00:00 2026' };
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function settle(ms = 50): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

let root = '';
const savedOmcHome = process.env.OMC_HOME;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-pane-input-'));
  process.env.OMC_HOME = root;
  lockFault.error = null;
});

afterEach(() => {
  if (savedOmcHome === undefined) delete process.env.OMC_HOME;
  else process.env.OMC_HOME = savedOmcHome;
  rmSync(root, { recursive: true, force: true });
});

const paneInputDir = (): string => join(root, 'state', 'pane-input');

describe('withPaneInputLock', () => {
  it('creates the lock directory under the global state root and leaves no lock file behind', async () => {
    await expect(withPaneInputLock(SOCKET, '%1', 1_000, async () => 'done')).resolves.toBe('done');

    expect(existsSync(paneInputDir())).toBe(true);
    expect(readdirSync(paneInputDir()).filter(name => name.endsWith('.lock'))).toEqual([]);
  });

  it('does not overlap two calls on one pane', async () => {
    const order: string[] = [];
    const gate = deferred();
    const first = withPaneInputLock(SOCKET, '%1', 5_000, async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
      return 'first';
    });
    await settle();
    const second = withPaneInputLock(SOCKET, '%1', 5_000, async () => {
      order.push('second:start');
      order.push('second:end');
      return 'second';
    });
    await settle();
    expect(order).toEqual(['first:start']);

    gate.release();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(order).toEqual(['first:start', 'first:end', 'second:start', 'second:end']);
  });

  it('returns PANE_INPUT_BUSY when the wait ends first, without running fn', async () => {
    const gate = deferred();
    const holder = withPaneInputLock(SOCKET, '%1', 5_000, () => gate.promise);
    await settle();

    const fn = vi.fn(async () => 'late');
    await expect(withPaneInputLock(SOCKET, '%1', 30, fn)).resolves.toBe(PANE_INPUT_BUSY);
    expect(fn).not.toHaveBeenCalled();

    gate.release();
    await holder;
  });

  it('does not make two different panes wait for each other', async () => {
    const gate = deferred();
    const holder = withPaneInputLock(SOCKET, '%1', 5_000, () => gate.promise);
    await settle();

    await expect(withPaneInputLock(SOCKET, '%2', 30, async () => 'free')).resolves.toBe('free');

    gate.release();
    await holder;
  });

  it('maps a lock timeout before fn starts to PANE_INPUT_BUSY', async () => {
    lockFault.error = new Error('process_identity_lock_timeout');
    const fn = vi.fn(async () => 'ran');
    await expect(withPaneInputLock(SOCKET, '%1', 1_000, fn)).resolves.toBe(PANE_INPUT_BUSY);
    expect(fn).not.toHaveBeenCalled();
  });

  it('runs fn without the lock when the lock fails before fn starts', async () => {
    lockFault.error = new Error('process_start_identity_unavailable');
    const fn = vi.fn(async () => 'ran');
    await expect(withPaneInputLock(SOCKET, '%1', 1_000, fn)).resolves.toBe('ran');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('passes an error from fn through without running fn a second time', async () => {
    const fn = vi.fn(async () => { throw new Error('send failed'); });
    await expect(withPaneInputLock(SOCKET, '%1', 1_000, fn)).rejects.toThrow('send failed');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('does not turn a lock-timeout message raised by fn into PANE_INPUT_BUSY', async () => {
    const fn = vi.fn(async () => { throw new Error('process_identity_lock_timeout'); });
    await expect(withPaneInputLock(SOCKET, '%1', 1_000, fn)).rejects.toThrow('process_identity_lock_timeout');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('pane input record', () => {
  const record = (overrides: Partial<PaneInputRecord> = {}): PaneInputRecord => ({
    schema_version: 1,
    server_pid: 4242,
    typed_sha256: 'a'.repeat(64),
    ...overrides,
  });
  const recordFiles = (): string[] => readdirSync(paneInputDir()).filter(name => name.endsWith('.json'));

  it('returns null when there is no record', () => {
    expect(readPaneInputRecord(identity(), '%1')).toBeNull();
  });

  it('reads back a record written for the same tmux server', () => {
    const written = record({ wait: { reason: 'pane_in_copy_mode', since: '2026-12-31T04:00:00.000Z' } });
    writePaneInputRecord(identity(), '%1', written);
    expect(readPaneInputRecord(identity(), '%1')).toEqual(written);
  });

  it('returns null for a record that belongs to another tmux server', () => {
    writePaneInputRecord(identity(4242), '%1', record());
    expect(readPaneInputRecord(identity(5555), '%1')).toBeNull();
  });

  it('returns null for a record that is not valid JSON', () => {
    writePaneInputRecord(identity(), '%1', record());
    writeFileSync(join(paneInputDir(), recordFiles()[0]), '{ not json');
    expect(readPaneInputRecord(identity(), '%1')).toBeNull();
  });

  it('keeps the records of different panes apart', () => {
    writePaneInputRecord(identity(), '%1', record());
    expect(readPaneInputRecord(identity(), '%2')).toBeNull();
    expect(recordFiles()).toHaveLength(1);
  });

  it('removes the record when it has neither typed_sha256 nor wait', () => {
    writePaneInputRecord(identity(), '%1', record());
    expect(recordFiles()).toHaveLength(1);

    writePaneInputRecord(identity(), '%1', { schema_version: 1, server_pid: 4242 });
    expect(recordFiles()).toEqual([]);
    expect(readPaneInputRecord(identity(), '%1')).toBeNull();
  });

  it('swallows a write error', () => {
    // The pane-input path is a regular file, so no record can be written under it.
    mkdirSync(join(root, 'state'), { recursive: true });
    writeFileSync(paneInputDir(), 'not a directory');

    expect(() => writePaneInputRecord(identity(), '%1', record())).not.toThrow();
    expect(readFileSync(paneInputDir(), 'utf8')).toBe('not a directory');
  });

  it.skipIf(process.platform === 'win32')('stores the record with mode 0600 and leaves no temporary file', () => {
    writePaneInputRecord(identity(), '%1', record());

    const [file] = recordFiles();
    expect(statSync(join(paneInputDir(), file)).mode & 0o777).toBe(0o600);
    expect(readdirSync(paneInputDir())).toEqual([file]);
  });
});
