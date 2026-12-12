import { describe, it, expect, afterEach, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawnSync: vi.fn(() => ({ status: 0 })) };
});

import { spawnSync } from 'child_process';
import { commandExists } from '../servers.js';

const spawnSyncMock = vi.mocked(spawnSync);

describe('commandExists', () => {
  const originalPlatform = process.platform;

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    spawnSyncMock.mockClear();
  });

  it('probes with where and a hidden window on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });

    expect(commandExists('typescript-language-server')).toBe(true);

    expect(spawnSyncMock).toHaveBeenCalledWith(
      'where',
      ['typescript-language-server'],
      expect.objectContaining({ stdio: 'ignore', windowsHide: true }),
    );
  });

  it('probes with which on linux', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });

    expect(commandExists('typescript-language-server')).toBe(true);

    expect(spawnSyncMock.mock.calls[0][0]).toBe('which');
  });
});
