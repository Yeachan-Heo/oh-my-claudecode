import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prWatchDaemonStatus, processStartToken, stopPrWatchDaemon } from '../daemon.js';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(() => 'Thu Dec 31 15:42:00 2026\n') };
});

function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

beforeEach(() => {
  vi.mocked(execFileSync).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('processStartToken on systems that ask ps', () => {
  it('asks ps under a fixed zone and language, whatever the caller has set', () => {
    vi.stubEnv('TZ', 'Europe/Warsaw');
    vi.stubEnv('LC_ALL', 'pl_PL.UTF-8');
    vi.stubEnv('LANG', 'pl_PL.UTF-8');

    const token = onPlatform('darwin', () => processStartToken(4242));

    expect(token).toBe('Thu Dec 31 15:42:00 2026');
    expect(execFileSync).toHaveBeenCalledWith(
      'ps',
      ['-o', 'lstart=', '-p', '4242'],
      expect.objectContaining({
        env: expect.objectContaining({ TZ: 'UTC', LC_ALL: 'C', LANG: 'C', PATH: process.env.PATH }),
      }),
    );
  });
});

const UTC_START = 'Thu Dec 31 15:42:00 2026';
const LOCAL_START = 'Thu Dec 31 16:42:00 2026';

describe('pr-watch daemon record read by status and stop', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-pr-watch-record-'));
    // ps prints the start time in the zone of the process it runs in: the fixed zone, or the caller's when none is set.
    vi.mocked(execFileSync).mockImplementation((_file, _args, options) => `${options?.env?.TZ === 'UTC' ? UTC_START : LOCAL_START}\n`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.mocked(execFileSync).mockImplementation(() => `${UTC_START}\n`);
  });

  function writeRecord(record: Record<string, unknown>): void {
    writeFileSync(join(root, 'daemon.pid'), JSON.stringify(record));
  }

  it('a live daemon whose record predates the fixed zone is still recognized as running', () => {
    writeRecord({ pid: 4242, startToken: LOCAL_START });
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(onPlatform('darwin', () => prWatchDaemonStatus(root))).toEqual({ running: true, pid: 4242 });
  });

  it('stop signals a daemon whose record predates the fixed zone, and removes the record', () => {
    writeRecord({ pid: 4242, startToken: LOCAL_START });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(onPlatform('darwin', () => stopPrWatchDaemon(root))).toEqual({
      success: true,
      message: 'pr-watch daemon stopped (pid 4242)',
      pid: 4242,
    });
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    expect(existsSync(join(root, 'daemon.pid'))).toBe(false);
  });

  it('a process with another start time is not the daemon: status reports it stopped and stop does not signal it', () => {
    writeRecord({ pid: 4242, startToken: 'Mon Jan 1 00:00:00 2001' });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(onPlatform('darwin', () => prWatchDaemonStatus(root))).toEqual({ running: false });
    expect(onPlatform('darwin', () => stopPrWatchDaemon(root)).success).toBe(false);
    expect(kill).not.toHaveBeenCalledWith(4242, 'SIGTERM');
  });

  it('a record written with the fixed-zone format is matched by the fixed-zone start time', () => {
    writeRecord({ pid: 4242, startToken: UTC_START, tokenFormat: 2 });
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    expect(onPlatform('darwin', () => prWatchDaemonStatus(root))).toEqual({ running: true, pid: 4242 });
  });
});
