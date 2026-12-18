import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  STAR_REMINDER_MESSAGE,
  STAR_REMINDER_RECHECK_MS,
  markStarReminderShown,
  readStarReminderState,
  starReminderNeedsCheck,
  starReminderStatePath,
  starredFromGhResult,
  writeStarReminderState,
} from '../../../scripts/lib/star-reminder.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-18T10:00:00.000Z');

describe('star reminder state (scripts/lib/star-reminder.mjs)', () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), 'omc-star-reminder-'));
    vi.stubEnv('HOME', sandbox);
    vi.stubEnv('XDG_STATE_HOME', join(sandbox, 'state'));
    vi.stubEnv('OMC_HOME', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('keeps its state file in the global OMC state root', () => {
    if (process.platform !== 'linux') return;
    expect(starReminderStatePath()).toBe(join(sandbox, 'state', 'omc', 'star-reminder.json'));
  });

  it('reads defaults when no state file exists', () => {
    expect(readStarReminderState()).toEqual({ checkedAt: null, starred: null, shownAt: null });
  });

  it('round-trips the state through an atomic write', () => {
    writeStarReminderState({ checkedAt: '2026-12-01T00:00:00.000Z', starred: false, shownAt: null });
    expect(readStarReminderState()).toEqual({
      checkedAt: '2026-12-01T00:00:00.000Z',
      starred: false,
      shownAt: null,
    });
    expect(existsSync(starReminderStatePath())).toBe(true);
  });

  it('treats a corrupt state file as defaults', () => {
    mkdirSync(join(starReminderStatePath(), '..'), { recursive: true });
    writeFileSync(starReminderStatePath(), '{not json');
    expect(readStarReminderState()).toEqual({ checkedAt: null, starred: null, shownAt: null });
  });

  it('marks the reminder shown and keeps the other fields', () => {
    writeStarReminderState({ checkedAt: '2026-12-01T00:00:00.000Z', starred: false, shownAt: null });
    markStarReminderShown(NOW);
    const state = JSON.parse(readFileSync(starReminderStatePath(), 'utf-8'));
    expect(state).toEqual({
      checkedAt: '2026-12-01T00:00:00.000Z',
      starred: false,
      shownAt: new Date(NOW).toISOString(),
    });
  });

  describe('starReminderNeedsCheck', () => {
    it('asks for a check when nothing was checked yet', () => {
      expect(starReminderNeedsCheck({ checkedAt: null, starred: null, shownAt: null }, NOW)).toBe(true);
    });

    it('asks for a check once the last one is 30 days old', () => {
      const checkedAt = new Date(NOW - STAR_REMINDER_RECHECK_MS).toISOString();
      expect(starReminderNeedsCheck({ checkedAt, starred: false, shownAt: null }, NOW)).toBe(true);
    });

    it('does not ask for a check within 30 days', () => {
      const checkedAt = new Date(NOW - 29 * DAY_MS).toISOString();
      expect(starReminderNeedsCheck({ checkedAt, starred: false, shownAt: null }, NOW)).toBe(false);
    });

    it('never asks for a check after the repository was starred', () => {
      expect(starReminderNeedsCheck({ checkedAt: null, starred: true, shownAt: null }, NOW)).toBe(false);
    });

    it('never asks for a check after the reminder was shown', () => {
      const shownAt = new Date(NOW).toISOString();
      expect(starReminderNeedsCheck({ checkedAt: null, starred: false, shownAt }, NOW)).toBe(false);
    });
  });

  describe('starredFromGhResult', () => {
    it('reads exit 0 as starred', () => {
      expect(starredFromGhResult({ status: 0, stderr: '' })).toBe(true);
    });

    it('reads exit 1 with HTTP 404 on stderr as not starred', () => {
      expect(starredFromGhResult({ status: 1, stderr: 'gh: Not Found (HTTP 404)\n' })).toBe(false);
    });

    it('reads 404 on stdout only as unknown', () => {
      expect(starredFromGhResult({ status: 1, stderr: '', stdout: 'HTTP 404' })).toBeNull();
    });

    it('reads a missing gh binary as unknown', () => {
      expect(starredFromGhResult({ status: null, error: Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }) })).toBeNull();
    });

    it('reads any other failure as unknown', () => {
      expect(starredFromGhResult({ status: 4, stderr: 'gh auth login required' })).toBeNull();
    });
  });

  it('exposes a message that names the repository', () => {
    expect(STAR_REMINDER_MESSAGE).toContain('https://github.com/Yeachan-Heo/oh-my-claudecode');
  });
});
