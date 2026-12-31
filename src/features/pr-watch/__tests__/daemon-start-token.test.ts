import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStartToken } from '../daemon.js';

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
