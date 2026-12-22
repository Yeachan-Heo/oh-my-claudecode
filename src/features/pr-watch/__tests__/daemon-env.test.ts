import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createPrWatchDaemonEnv, prWatchDaemonStatus, stopPrWatchDaemon } from '../daemon.js';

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

  it('keeps the Windows exe-search guard in the child environment', () => {
    const env = onPlatform('win32', () => createPrWatchDaemonEnv(SOURCE));
    expect(env.NoDefaultCurrentDirectoryInExePath).toBe('1');
    expect(env.APPDATA).toBe(SOURCE.APPDATA);
  });
});

describe('daemon pid file', () => {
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
