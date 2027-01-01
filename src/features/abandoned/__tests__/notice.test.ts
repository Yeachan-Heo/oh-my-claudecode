import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takeAbandonedNotices, type ShownMail } from '../notice.js';
import { readAbandonedState, updateAbandonedState, type AbandonedItem } from '../state.js';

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
const TEAM_KEY = 'team:instance-1:4321:linux:boot-a:777';
const PROCESS_KEY = 'process:record-1';
const PROCESS_NAME = 'lsp process (pid 4321)';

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

function busyTeam(name: string): string {
  return `[OMC] Team ${name} in /work/app lost its leader but is still working. Nothing was stopped. Take it over from a Claude session in that directory: omc team takeover ${name}`;
}

describe('abandoned notices', () => {
  let root: string;
  let file: string;

  beforeEach(() => {
    lockMode.busy = false;
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-abandoned-notice-')));
    file = join(root, 'abandoned', 'state.json');
    mkdirSync(join(root, 'abandoned'), { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each<[string, Partial<AbandonedItem>, string]>([
    [
      'a team that is busy',
      { state: 'busy' },
      '[OMC] Team api in /work/app lost its leader but is still working. Nothing was stopped. Take it over from a Claude session in that directory: omc team takeover api',
    ],
    [
      'a team that is unknown',
      { state: 'unknown' },
      '[OMC] Team api in /work/app may have lost its leader, but OMC could not confirm it. Nothing was stopped.',
    ],
    [
      'a team that is stopped',
      { state: 'stopped' },
      '[OMC] Team api in /work/app lost its leader and was idle, so its workers were stopped. Reports, tasks and worktrees are kept. From a Claude session in that directory run: omc team takeover api. Then: omc team wake api',
    ],
    [
      'a team that is refused',
      { state: 'refused', evidence: 'a worker is still running' },
      '[OMC] Team api in /work/app lost its leader, but its workers could not all be stopped (a worker is still running). See: omc doctor processes',
    ],
    [
      'a process that is busy',
      { kind: 'process', name: PROCESS_NAME, state: 'busy' },
      '[OMC] An orphaned lsp process (pid 4321) is still working. Nothing was stopped. See: omc doctor processes',
    ],
    [
      'a process that is stopped',
      { kind: 'process', name: PROCESS_NAME, state: 'stopped' },
      '[OMC] An orphaned lsp process (pid 4321) was stopped: the session that started it is gone.',
    ],
    [
      'a process that is refused',
      { kind: 'process', name: PROCESS_NAME, state: 'refused', evidence: 'SIGTERM was refused' },
      '[OMC] An orphaned lsp process (pid 4321) could not be stopped (SIGTERM was refused). See: omc doctor processes',
    ],
  ])('shows the exact message for %s', async (_label, overrides, expected) => {
    updateAbandonedState(() => [itemOf(overrides.kind === 'process' ? PROCESS_KEY : TEAM_KEY, overrides)], NOW, { file });

    expect(await takeAbandonedNotices(NOW, { file })).toEqual([expected]);
  });

  it('shows nothing and marks nothing for a waiting team or an unknown process', async () => {
    updateAbandonedState(
      () => [
        itemOf(TEAM_KEY, { state: 'waiting' }),
        itemOf(PROCESS_KEY, { kind: 'process', name: PROCESS_NAME, state: 'unknown' }),
      ],
      NOW,
      { file },
    );

    expect(await takeAbandonedNotices(NOW, { file })).toEqual([]);
    expect(readAbandonedState(file).items.map((item) => [item.notified_state, item.notified_at])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('shows a state once, then shows the next state of the same entry', async () => {
    updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });
    expect(await takeAbandonedNotices(NOW, { file })).toEqual([busyTeam('api')]);

    expect(await takeAbandonedNotices(NOW + 1, { file })).toEqual([]);

    updateAbandonedState((items) => items.map((item): AbandonedItem => ({ ...item, state: 'stopped' })), NOW + 2, { file });
    expect(await takeAbandonedNotices(NOW + 3, { file })).toEqual([
      '[OMC] Team api in /work/app lost its leader and was idle, so its workers were stopped. Reports, tasks and worktrees are kept. From a Claude session in that directory run: omc team takeover api. Then: omc team wake api',
    ]);
  });

  it('shows at most five entries per call and the sixth on the next call', async () => {
    const six = Array.from({ length: 6 }, (_, index) =>
      itemOf(`team:instance-${index + 1}:${index + 1}:linux:boot-a:${index + 1}`, { name: `api-${index + 1}`, state: 'busy' }),
    );
    updateAbandonedState(() => six, NOW, { file });

    expect(await takeAbandonedNotices(NOW, { file })).toEqual(six.slice(0, 5).map((item) => busyTeam(item.name)));
    expect(await takeAbandonedNotices(NOW + 1, { file })).toEqual([busyTeam('api-6')]);
    expect(await takeAbandonedNotices(NOW + 2, { file })).toEqual([]);
  });

  it('returns nothing and changes nothing when the lock is held by another process', async () => {
    updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });
    const before = readFileSync(file, 'utf8');
    lockMode.busy = true;

    expect(await takeAbandonedNotices(NOW, { file })).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(before);

    lockMode.busy = false;
    expect(await takeAbandonedNotices(NOW + 1, { file })).toEqual([busyTeam('api')]);
  });

  it('returns nothing and leaves a broken file as it is', async () => {
    writeFileSync(file, 'not json');

    expect(await takeAbandonedNotices(NOW, { file })).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('not json');
  });

  it('returns nothing and creates nothing when there is no state file', async () => {
    const absent = join(root, 'elsewhere', 'state.json');

    expect(await takeAbandonedNotices(NOW, { file: absent })).toEqual([]);
    expect(existsSync(dirname(absent))).toBe(false);
  });

  describe('a team the session start showed in its team-mail block', () => {
    const OMC_ROOT = '/state/app';

    function shownMail(overrides: Partial<ShownMail> = {}): ShownMail {
      return { teams: ['api'], omcRoot: OMC_ROOT, resolveRoot: () => Promise.resolve(OMC_ROOT), ...overrides };
    }

    it('is passed over when it resolves to the same state root, and marked shown without a message', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });

      expect(await takeAbandonedNotices(NOW, { file, shownMail: shownMail() })).toEqual([]);
      expect(readAbandonedState(file).items[0]).toMatchObject({ notified_state: 'busy', notified_at: at(NOW) });
      expect(await takeAbandonedNotices(NOW + 1, { file })).toEqual([]);
    });

    it('is shown when it is refused, because the block does not tell how to handle a refused team', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'refused', evidence: 'a worker is still running' })], NOW, { file });

      expect(await takeAbandonedNotices(NOW, { file, shownMail: shownMail() })).toEqual([
        '[OMC] Team api in /work/app lost its leader, but its workers could not all be stopped (a worker is still running). See: omc doctor processes',
      ]);
    });

    it('is shown when a team of the same name resolves to another state root', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });

      const otherRoot = shownMail({ resolveRoot: () => Promise.resolve('/state/other') });
      expect(await takeAbandonedNotices(NOW, { file, shownMail: otherRoot })).toEqual([busyTeam('api')]);
    });

    it('is shown when its directory cannot be resolved', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });

      const unresolved = shownMail({ resolveRoot: () => Promise.reject(new Error('unreadable')) });
      expect(await takeAbandonedNotices(NOW, { file, shownMail: unresolved })).toEqual([busyTeam('api')]);
    });

    it('is shown when the block does not name it', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'busy' })], NOW, { file });

      expect(await takeAbandonedNotices(NOW, { file, shownMail: shownMail({ teams: ['other'] }) })).toEqual([busyTeam('api')]);
    });

    it('is not marked when it has no message to show', async () => {
      updateAbandonedState(() => [itemOf(TEAM_KEY, { state: 'waiting' })], NOW, { file });

      expect(await takeAbandonedNotices(NOW, { file, shownMail: shownMail() })).toEqual([]);
      expect(readAbandonedState(file).items[0]).toMatchObject({ notified_state: null, notified_at: null });
    });

    it('takes no place among the five shown', async () => {
      const six = Array.from({ length: 6 }, (_, index) =>
        itemOf(`team:instance-${index + 1}:${index + 1}:linux:boot-a:${index + 1}`, { name: `api-${index + 1}`, state: 'busy' }),
      );
      updateAbandonedState(() => six, NOW, { file });

      expect(await takeAbandonedNotices(NOW, { file, shownMail: shownMail({ teams: ['api-1'] }) })).toEqual(
        six.slice(1).map((item) => busyTeam(item.name)),
      );
      expect(await takeAbandonedNotices(NOW + 1, { file })).toEqual([]);
    });
  });
});
