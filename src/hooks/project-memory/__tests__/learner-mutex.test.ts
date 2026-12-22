/**
 * Regression test: a learner write that fails must run once, not twice.
 */

import { describe, it, expect, vi } from 'vitest';
import { learnFromToolOutput } from '../learner.js';
import { withProjectMemoryLock } from '../storage.js';

vi.mock('../storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage.js')>();
  return {
    ...actual,
    withProjectMemoryLock: vi.fn(async () => {
      throw new Error('lock timeout');
    }),
  };
});

describe('project memory learner write mutex', () => {
  it('runs a failing write once and rejects with its error', async () => {
    await expect(
      learnFromToolOutput('Read', { file_path: 'src/a.ts' }, '', '/tmp/learner-mutex-project')
    ).rejects.toThrow('lock timeout');
    expect(withProjectMemoryLock).toHaveBeenCalledTimes(1);
  });
});
