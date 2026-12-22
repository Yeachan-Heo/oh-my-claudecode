import { describe, expect, it } from 'vitest';
import { createPrWatchDaemonEnv } from '../daemon.js';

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
