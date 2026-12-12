import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { addWorkingMemoryEntry, getWorkingMemory, pruneOldEntries } from '../hooks/notepad/index.js';

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// Entry times are written in UTC, so an entry has the same age in every timezone.
describe('pruneOldEntries timezone', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'notepad-prune-timezone-test-'));
    vi.stubEnv('HOME', testDir);
    vi.stubEnv('USERPROFILE', testDir);
    vi.stubEnv('OMC_STATE_DIR', join(testDir, 'centralized-state'));
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(testDir, { recursive: true, force: true });
  });

  /** Write one note a minute before the cutoff and one a minute after it, then prune at `now`. */
  const expectOnlyOlderPruned = (now: number, daysOld?: number): void => {
    const cutoff = now - (daysOld ?? 7) * DAY_MS;
    vi.setSystemTime(cutoff - MINUTE_MS);
    expect(addWorkingMemoryEntry(testDir, 'older than the limit')).toBe(true);
    vi.setSystemTime(cutoff + MINUTE_MS);
    expect(addWorkingMemoryEntry(testDir, 'newer than the limit')).toBe(true);

    vi.setSystemTime(now);
    const result = pruneOldEntries(testDir, daysOld);

    expect(result).toEqual({ pruned: 1, remaining: 1 });
    const memory = getWorkingMemory(testDir);
    expect(memory).toContain('newer than the limit');
    expect(memory).not.toContain('older than the limit');
  };

  // The offsets check that the stubbed TZ is really in use.
  describe.each([
    ['UTC', 0],
    ['Asia/Seoul', -540],
    ['America/Los_Angeles', 480],
  ])('in %s', (timeZone, offset) => {
    const now = Date.UTC(2026, 11, 10, 20, 0); // already the next day in Seoul

    it.each([
      ['the default 7 days', undefined],
      ['1 day', 1],
    ])('prunes only entries older than %s', (_limit, daysOld) => {
      vi.stubEnv('TZ', timeZone);
      expect(new Date(now).getTimezoneOffset()).toBe(offset);

      expectOnlyOlderPruned(now, daysOld);
    });
  });

  it.each([
    ['start', Date.UTC(2026, 2, 12, 12, 0), [480, 420]],
    ['end', Date.UTC(2026, 10, 5, 12, 0), [420, 480]],
  ])('counts 24-hour days across the %s of daylight saving time', (_change, now, offsets) => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect([now - 7 * DAY_MS, now].map((time) => new Date(time).getTimezoneOffset())).toEqual(offsets);

    expectOnlyOlderPruned(now);
  });
});
