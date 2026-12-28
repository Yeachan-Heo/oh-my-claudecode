import { afterEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ path: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const realReadFileSync = actual.readFileSync;
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof realReadFileSync>) => {
      if (fault.path && String(args[0]) === fault.path) {
        throw Object.assign(new Error('EACCES: simulated hidepid read denial'), { code: 'EACCES' });
      }
      return realReadFileSync(...args);
    }) as typeof realReadFileSync,
  };
});

import { isServiceOwnerGroupConfirmedStopped } from '../runtime-owner-client.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';

describe('service owner group inspection tolerates unreadable /proc entries', () => {
  afterEach(() => {
    fault.path = '';
  });

  it.skipIf(process.platform !== 'linux')(
    'keeps an empty group confirmed stopped when one unrelated /proc entry is unreadable',
    () => {
      const start = currentProcessStartIdentity();
      if (!start) throw new Error('fixture process identity unavailable');
      fault.path = '/proc/1/stat';
      expect(isServiceOwnerGroupConfirmedStopped(2_147_483_647, start)).toBe(true);
    },
  );
});
