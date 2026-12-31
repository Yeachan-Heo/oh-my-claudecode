import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { createPrWatchDaemonEnv, prWatchDaemonStatus, startPrWatchDaemon, stopPrWatchDaemon } from '../daemon.js';

const SOURCE = {
  PATH: '/bin',
  APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
  HTTPS_PROXY: 'http://proxy:3128',
  NO_PROXY: 'localhost',
  NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
  GH_ENTERPRISE_TOKEN: 'ghe-token',
  GH_TOKEN: 'gh-token',
  UNRELATED_SECRET: 'not-passed',
};

function onPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
}

describe('createPrWatchDaemonEnv', () => {
  it('passes the gh configuration, proxy and certificate settings and drops other variables', () => {
    const env = onPlatform('linux', () => createPrWatchDaemonEnv(SOURCE));
    expect(env).toMatchObject({
      APPDATA: SOURCE.APPDATA,
      LOCALAPPDATA: SOURCE.LOCALAPPDATA,
      HTTPS_PROXY: 'http://proxy:3128',
      NO_PROXY: 'localhost',
      NODE_EXTRA_CA_CERTS: '/etc/ca.pem',
      GH_ENTERPRISE_TOKEN: 'ghe-token',
    });
    expect(env).not.toHaveProperty('UNRELATED_SECRET');
    expect(env).not.toHaveProperty('NoDefaultCurrentDirectoryInExePath');
  });

  it('keeps OMC_DAEMON_HANDOFF, so a successor can hand off again', () => {
    const env = onPlatform('linux', () => createPrWatchDaemonEnv({ ...SOURCE, OMC_DAEMON_HANDOFF: '1' }));
    expect(env.OMC_DAEMON_HANDOFF).toBe('1');
  });

  it('keeps the Windows exe-search guard in the child environment', () => {
    const env = onPlatform('win32', () => createPrWatchDaemonEnv(SOURCE));
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    expect(env.APPDATA).toBe(SOURCE.APPDATA);
  });
});

describe('daemon pid file', () => {
  it('a start while another start holds the lock spawns nothing and writes no pid file', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr-watch-start-'));
    const held = acquireFileLockSync(join(root, 'daemon.lock'));
    try {
      expect(held).not.toBeNull();
      const result = startPrWatchDaemon(root, {}, { modulePath: join(root, 'missing.js') });
      expect(result).toEqual({
        success: false,
        message: `pr-watch daemon is being started by another process (lock: ${join(root, 'daemon.lock')})`,
      });
      expect(existsSync(join(root, 'daemon.pid'))).toBe(false);
    } finally {
      if (held) releaseFileLockSync(held);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a pid whose start time is another process is not the daemon, and stop sends it no signal', () => {
    const root = mkdtempSync(join(tmpdir(), 'pr-watch-pid-'));
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      writeFileSync(join(root, 'daemon.pid'), JSON.stringify({ pid: process.pid, startToken: 'another-start-time' }));
      expect(prWatchDaemonStatus(root)).toEqual({ running: false });
      expect(stopPrWatchDaemon(root).success).toBe(false);
      expect(kill.mock.calls.some(([, signal]) => signal === 'SIGTERM')).toBe(false);
    } finally {
      kill.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
