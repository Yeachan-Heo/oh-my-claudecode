import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  abandonedStateFile,
  markNotified,
  readAbandonedState,
  updateAbandonedState,
  type AbandonedItem,
} from '../state.js';

// While `busy` is set, every state lock attempt reports busy, as a lock held by another process does.
const lockMode = vi.hoisted(() => ({ busy: false }));

vi.mock('../../../../scripts/lib/state-lock.mjs', async (importOriginal) => {
  // @ts-expect-error Hook runtime source is intentionally JavaScript-only.
  const actual = await importOriginal<typeof import('../../../../scripts/lib/state-lock.mjs')>();
  return {
    ...actual,
    withStateFileLockSync: (...args: Parameters<typeof actual.withStateFileLockSync>) =>
      lockMode.busy ? { acquired: false, value: undefined } : actual.withStateFileLockSync(...args),
  };
});

const NOW = Date.parse('2026-12-31T12:00:00.000Z');
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const KEY = 'team:instance-1:4321:linux:boot-a:777';
const PROCESS_KEY = 'process:record-1';

function at(ms: number): string {
  return new Date(ms).toISOString();
}

function itemOf(key: string, overrides: Partial<AbandonedItem> = {}): AbandonedItem {
  return {
    key,
    kind: 'team',
    name: 'api',
    cwd: '/work/app',
    first_seen_at: at(NOW),
    checked_at: at(NOW),
    state: 'waiting',
    cause: 'leader_dead',
    evidence: 'the leader session is gone',
    notified_state: null,
    notified_at: null,
    ...overrides,
  };
}

describe('abandoned state', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    lockMode.busy = false;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-abandoned-state-')));
    file = join(root, 'abandoned', 'state.json');
    mkdirSync(join(root, 'abandoned'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('writes the state file with mode 0600 and the schema version', () => {
    const result = updateAbandonedState(() => [itemOf(KEY)], NOW, { file });

    expect(result).toEqual({ acquired: true, broken: false, items: [itemOf(KEY)] });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written.schema_version).toBe(1);
    expect(written.items).toEqual([itemOf(KEY)]);
  });

  it('keeps the notified state and time the file holds when a caller rewrites the entry', () => {
    updateAbandonedState(() => [itemOf(KEY, { state: 'stopped' })], NOW, { file });
    markNotified(() => [KEY], NOW + 1_000, { file });

    const result = updateAbandonedState(
      (items) => items.map((item) => ({ ...item, state: 'busy', checked_at: at(NOW + 60_000), notified_state: null, notified_at: null })),
      NOW + 60_000,
      { file },
    );

    expect(result).toMatchObject({ acquired: true, items: [{ key: KEY, state: 'busy', notified_state: 'stopped', notified_at: at(NOW + 1_000) }] });
    expect(readAbandonedState(file).items[0]).toMatchObject({ notified_state: 'stopped', notified_at: at(NOW + 1_000) });
  });

  it('gives the stored items to the pick under the lock and marks only the keys it returns', () => {
    updateAbandonedState(() => [itemOf(KEY, { state: 'busy' }), itemOf(PROCESS_KEY, { kind: 'process', name: 'lsp', state: 'busy' })], NOW, { file });
    const seen: string[][] = [];

    const result = markNotified((items) => {
      seen.push(items.map((item) => item.key));
      return [PROCESS_KEY];
    }, NOW + 1_000, { file });

    expect(seen).toEqual([[KEY, PROCESS_KEY]]);
    expect(result).toMatchObject({
      acquired: true,
      items: [
        { key: KEY, notified_state: null, notified_at: null },
        { key: PROCESS_KEY, notified_state: 'busy', notified_at: at(NOW + 1_000) },
      ],
    });
  });

  it('records the state an entry has in the file and the time it was reported', () => {
    updateAbandonedState(() => [itemOf(KEY, { state: 'refused' }), itemOf(PROCESS_KEY, { kind: 'process', name: 'lsp', state: 'busy' })], NOW, { file });

    const result = markNotified(() => [KEY, 'team:unknown:0:0'], NOW + 5_000, { file });

    expect(result).toMatchObject({
      acquired: true,
      items: [
        { key: KEY, state: 'refused', notified_state: 'refused', notified_at: at(NOW + 5_000) },
        { key: PROCESS_KEY, state: 'busy', notified_state: null, notified_at: null },
      ],
    });
  });

  it('drops stopped and refused entries seven days after they were reported, and keeps the others', () => {
    const stoppedNeverShown = 'process:record-2';
    updateAbandonedState(
      () => [
        itemOf(KEY, { state: 'stopped' }),
        itemOf(PROCESS_KEY, { kind: 'process', name: 'lsp', state: 'refused' }),
        itemOf('team:instance-2:55:linux:boot-a:9', { state: 'busy' }),
        itemOf(stoppedNeverShown, { kind: 'process', name: 'lsp', state: 'stopped' }),
      ],
      NOW,
      { file },
    );
    markNotified(() => [KEY, PROCESS_KEY, 'team:instance-2:55:linux:boot-a:9'], NOW, { file });

    const almostWeek = updateAbandonedState((items) => items, NOW + SEVEN_DAYS_MS - 1, { file });
    expect(almostWeek.acquired && almostWeek.items.map((item) => item.key)).toEqual([
      KEY,
      PROCESS_KEY,
      'team:instance-2:55:linux:boot-a:9',
      stoppedNeverShown,
    ]);

    const aWeek = updateAbandonedState((items) => items, NOW + SEVEN_DAYS_MS, { file });
    expect(aWeek.acquired && aWeek.items.map((item) => item.key)).toEqual(['team:instance-2:55:linux:boot-a:9', stoppedNeverShown]);
  });

  it('leaves the file alone and runs nothing when another process holds the lock', () => {
    updateAbandonedState(() => [itemOf(KEY)], NOW, { file });
    const before = readFileSync(file, 'utf8');
    lockMode.busy = true;
    const change = vi.fn(() => []);
    const pick = vi.fn(() => [KEY]);

    expect(updateAbandonedState(change, NOW + 1, { file })).toEqual({ acquired: false });
    expect(markNotified(pick, NOW + 1, { file })).toEqual({ acquired: false });
    expect(change).not.toHaveBeenCalled();
    expect(pick).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('refuses a change that gives two entries the same key and writes nothing', () => {
    expect(() => updateAbandonedState(() => [itemOf(KEY), itemOf(KEY)], NOW, { file })).toThrow(/twice/);
    expect(existsSync(file)).toBe(false);
  });

  it('reads an absent file as empty and writes nothing for an empty result', () => {
    const result = updateAbandonedState((items) => items, NOW, { file });

    expect(result).toEqual({ acquired: true, broken: false, items: [] });
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ['invalid JSON', 'not json'],
    ['another schema version', JSON.stringify({ schema_version: 2, items: [itemOf(KEY)] })],
    ['an unknown state', JSON.stringify({ schema_version: 1, items: [{ ...itemOf(KEY), state: 'stop' }] })],
    ['an unreadable time', JSON.stringify({ schema_version: 1, items: [{ ...itemOf(KEY), first_seen_at: 'soon' }] })],
    ['a repeated key', JSON.stringify({ schema_version: 1, items: [itemOf(KEY), itemOf(KEY, { state: 'stopped' })] })],
  ])('reads a file with %s as empty, so no entry survives it', (_label, text) => {
    writeFileSync(file, text);

    const seen: AbandonedItem[][] = [];
    const result = updateAbandonedState((items) => {
      seen.push([...items]);
      return items;
    }, NOW, { file });

    expect(seen).toEqual([[]]);
    expect(result).toEqual({ acquired: true, broken: true, items: [] });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ schema_version: 1, items: [] });
  });

  it('reads a broken file through readAbandonedState as broken and empty', () => {
    writeFileSync(file, JSON.stringify({ schema_version: 1, items: [itemOf(KEY)] }).replace('"api"', '7'));

    expect(readAbandonedState(file)).toEqual({ broken: true, items: [] });
  });

  it('names the default file in the global OMC state directory', () => {
    const omcHome = join(root, 'omc-home');
    const saved = { OMC_HOME: process.env.OMC_HOME, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.OMC_HOME = omcHome;
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    try {
      expect(abandonedStateFile()).toBe(join(omcHome, 'state', 'abandoned', 'state.json'));
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
