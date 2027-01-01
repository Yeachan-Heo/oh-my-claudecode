import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readJsonlRows } from '../../../lib/bounded-jsonl.js';
import {
  admission,
  createJournal,
  type EventRef,
  eventState,
  failedStarts,
  foldRows,
  needsNotice,
  type RuleRow,
  type RuleRun,
  ruleRunsFile,
  type RunEnd,
  type RunJournal,
  runsToday,
  type Settlement,
  settleRun,
  UNSTARTED_REASON,
} from '../journal.js';
import type { ProcessId, ProcessState } from '../processes.js';

const T = Date.parse('2026-12-31T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WATCHER: ProcessId = { pid: 4242, start: 'watcher-start' };

type Copying = Extract<RuleRow, { type: 'copying' }>;
type Spawning = Extract<RuleRow, { type: 'spawning' }>;
type Started = Extract<RuleRow, { type: 'started' }>;
type Done = Extract<RuleRow, { type: 'done' }>;

const iso = (ms: number): string => new Date(ms).toISOString();

function ref(key = 'pr:12', ruleId = 'review'): EventRef {
  return { ruleId, rule: 'review', key, subject: key.replace('pr:', '#') };
}

function copying(run: string, at = T, key = 'pr:12'): Copying {
  return { type: 'copying', at: iso(at), run, watcher: WATCHER, ...ref(key) };
}

function spawning(run: string, at = T, key = 'pr:12'): Spawning {
  return { type: 'spawning', at: iso(at), run, ...ref(key) };
}

function started(run: string, at = T, key = 'pr:12'): Started {
  return {
    type: 'started',
    at: iso(at),
    run,
    title: 'Review',
    sessionId: 'session',
    cwd: '/repo',
    worktree: null,
    pid: 7,
    start: 'claude-start',
    ...ref(key),
  };
}

function done(run: string, end: RunEnd, at = T): Done {
  return { type: 'done', at: iso(at), run, end, reason: null };
}

let dir: string;
let now: number;
let logs: string[];

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'event-rules-journal-')));
  now = T;
  logs = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function journal(): RunJournal {
  return createJournal({ dir, clock: () => now, log: (line) => logs.push(line) });
}

function rowsInFile(): RuleRow[] {
  return readJsonlRows(ruleRunsFile(dir)) as RuleRow[];
}

describe('admission under the file lock', () => {
  it('a second journal decides on the file as it is under the lock, not on the state it read earlier', () => {
    const first = journal();
    const second = journal();
    expect(second.read().runs.size).toBe(0);
    // Two runs are opened by another journal after the read: the decision under the lock sees both, and refuses a third.
    expect(first.reserve(copying('r1', T, 'pr:1'), 5)).toBe('start');
    expect(first.reserve(copying('r2', T, 'pr:2'), 5)).toBe('start');
    expect(second.reserve(copying('r3', T, 'pr:3'), 5)).toBe('full');
    expect(rowsInFile().filter((row) => row.type === 'copying')).toHaveLength(2);
  });

  it('commitSpawn of a run that another journal has closed writes nothing and returns false', () => {
    const owner = journal();
    const other = journal();
    expect(owner.reserve(copying('r1'), 5)).toBe('start');
    other.write([done('r1', 'stopped')]);
    expect(owner.commitSpawn(spawning('r1'))).toBe(false);
    expect(rowsInFile().some((row) => row.type === 'spawning')).toBe(false);
  });

  it('commitSpawn writes the spawning row of a run that is still open', () => {
    const owner = journal();
    owner.reserve(copying('r1'), 5);
    expect(owner.commitSpawn(spawning('r1'))).toBe(true);
    expect(rowsInFile().map((row) => row.type)).toEqual(['copying', 'spawning']);
  });
});

describe('rows that cannot be written', () => {
  it('while a row waits, nothing new starts; once the file works, the waiting row comes first', () => {
    const file = ruleRunsFile(dir);
    const writer = journal();
    mkdirSync(file);
    writer.write([started('r1', T, 'pr:12')]);
    expect(writer.flush()).toBe(false);
    expect(() => writer.reserve(copying('r2', T, 'pr:13'), 5)).toThrow();

    // The file works again. The next reserve writes the waiting started row first, without a flush of its own.
    rmSync(file, { recursive: true });
    expect(writer.reserve(copying('r2', T, 'pr:13'), 5)).toBe('start');
    expect(rowsInFile().map((row) => row.type)).toEqual(['started', 'copying']);
  });

  it('flushReport says whether it wrote the waiting rows: an idle flush writes nothing and reports nothing', () => {
    const file = ruleRunsFile(dir);
    const writer = journal();
    mkdirSync(file);
    writer.write([started('r1', T, 'pr:12')]);
    expect(writer.flushReport()).toBe('waiting');

    rmSync(file, { recursive: true });
    expect(writer.flushReport()).toBe('wrote');
    expect(rowsInFile().map((row) => row.type)).toEqual(['started']);
    expect(writer.flushReport()).toBe('idle');
  });

  it('rows() throws when the file cannot be read', () => {
    mkdirSync(ruleRunsFile(dir));
    expect(() => journal().rows()).toThrow();
  });
});

describe('foldRows', () => {
  it('a phase never goes back, and a repeated, late or second done row changes nothing', () => {
    const state = foldRows([
      copying('r1', T),
      spawning('r1', T + 1),
      started('r1', T + 2),
      copying('r1', T + 3),
      spawning('r1', T + 1),
      done('r1', 'ok', T + 4),
      done('r1', 'failed', T + 5),
    ]);
    const run = state.runs.get('r1');
    expect(run?.phase).toBe('started');
    expect(run?.done?.end).toBe('ok');
    expect(run?.watcher).toEqual(WATCHER);
    expect(run?.started?.pid).toBe(7);
    expect(run?.openedAt).toBe(T);
  });

  it('a run starts from any phase row that names it, even when its copying row is gone', () => {
    const run = foldRows([started('r2', T)]).runs.get('r2');
    expect(run?.phase).toBe('started');
    expect(run?.watcher).toBeNull();
  });
});

describe('eventState, runsToday and needsNotice for every end', () => {
  const ENDS: Array<{ end: RunEnd; closes: boolean; counts: boolean; notifies: boolean }> = [
    { end: 'ok', closes: true, counts: true, notifies: false },
    { end: 'failed', closes: true, counts: true, notifies: true },
    { end: 'stopped', closes: true, counts: true, notifies: false },
    { end: 'unknown', closes: true, counts: true, notifies: true },
    { end: 'cancelled', closes: false, counts: false, notifies: false },
    { end: 'not-started', closes: false, counts: false, notifies: false },
  ];

  it.each(ENDS)('a run that ended $end', ({ end, closes, counts, notifies }) => {
    const state = foldRows([copying('r1'), done('r1', end)]);
    expect(eventState(state, ref())).toBe(closes ? 'closed' : 'free');
    expect(runsToday(state, T).get('review') ?? 0).toBe(counts ? 1 : 0);
    expect(needsNotice(end, 0)).toBe(notifies);
  });

  it('a run without an end is open, and counts today', () => {
    const state = foldRows([copying('r1')]);
    expect(eventState(state, ref())).toBe('open');
    expect(runsToday(state, T).get('review')).toBe(1);
  });

  it('the event closes at the third not-started run, and only that run needs a notice', () => {
    const two = foldRows([copying('r1'), done('r1', 'not-started'), copying('r2'), done('r2', 'not-started')]);
    expect(failedStarts(two, ref())).toBe(2);
    expect(eventState(two, ref())).toBe('free');
    expect(needsNotice('not-started', failedStarts(two, ref()))).toBe(true);
    expect(needsNotice('not-started', 1)).toBe(false);

    const three = foldRows([...rowsOfTwo(), copying('r3'), done('r3', 'not-started')]);
    expect(eventState(three, ref())).toBe('closed');
  });

  function rowsOfTwo(): RuleRow[] {
    return [copying('r1'), done('r1', 'not-started'), copying('r2'), done('r2', 'not-started')];
  }
});

describe('admission', () => {
  it('reports closed, open, full, limit and then start, in that order', () => {
    const open = foldRows([copying('r1', T, 'pr:1')]);
    expect(admission(open, ref('pr:1'), 5, T)).toBe('open');

    const ran = foldRows([copying('r1', T, 'pr:1'), done('r1', 'ok')]);
    expect(admission(ran, ref('pr:1'), 5, T)).toBe('closed');
    expect(admission(ran, ref('pr:2'), 1, T)).toBe('limit');
    expect(admission(ran, ref('pr:2'), 2, T)).toBe('start');

    const full = foldRows([copying('r1', T, 'pr:1'), copying('r2', T, 'pr:2')]);
    expect(admission(full, ref('pr:3'), 5, T)).toBe('full');
  });

  it('a run from an earlier day does not count towards today', () => {
    const earlier = foldRows([copying('r1', T - 3 * DAY, 'pr:1'), done('r1', 'ok', T - 3 * DAY)]);
    expect(admission(earlier, ref('pr:2'), 1, T)).toBe('start');
  });
});

function runOf(phase: RuleRun['phase'], ageMin: number): RuleRun {
  const lastAt = T - ageMin * MIN;
  return { ...ref(), run: 'r1', phase, openedAt: lastAt, lastAt, watcher: WATCHER, started: null, done: null };
}

interface SettleRow {
  name: string;
  watcher: ProcessState;
  phase: RuleRun['phase'];
  ageMin: number;
  claude: ProcessState;
  want: Partial<{ kind: Settlement['kind']; end: RunEnd; kill: boolean; reason: string }>;
}

const SETTLE_ROWS: SettleRow[] = [
  { name: 'a live watcher holds a copying run', watcher: 'live', phase: 'copying', ageMin: 0, claude: 'dead', want: { kind: 'hold' } },
  { name: 'a live watcher holds a started run past the limit', watcher: 'live', phase: 'started', ageMin: 120, claude: 'live', want: { kind: 'hold' } },
  { name: 'an unknown watcher holds a copying run younger than 61 min', watcher: 'unknown', phase: 'copying', ageMin: 30, claude: 'dead', want: { kind: 'hold' } },
  { name: 'an unknown watcher holds a spawning run younger than 61 min', watcher: 'unknown', phase: 'spawning', ageMin: 30, claude: 'dead', want: { kind: 'hold' } },
  { name: 'an unknown watcher holds a started run younger than 61 min', watcher: 'unknown', phase: 'started', ageMin: 60, claude: 'live', want: { kind: 'hold' } },
  { name: 'an unknown watcher cancels a copying run at 61 min', watcher: 'unknown', phase: 'copying', ageMin: 61, claude: 'dead', want: { kind: 'end', end: 'cancelled', kill: false } },
  { name: 'an unknown watcher fails a started run at 61 min when claude lives', watcher: 'unknown', phase: 'started', ageMin: 61, claude: 'live', want: { kind: 'end', end: 'failed', kill: true, reason: 'timed out after 60 min' } },
  { name: 'a dead watcher cancels a copying run at once', watcher: 'dead', phase: 'copying', ageMin: 0, claude: 'dead', want: { kind: 'end', end: 'cancelled', kill: false } },
  { name: 'a dead watcher ends a spawning run as unknown, and it is not run again', watcher: 'dead', phase: 'spawning', ageMin: 0, claude: 'dead', want: { kind: 'end', end: 'unknown', kill: false, reason: UNSTARTED_REASON } },
  { name: 'a dead watcher ends a started run as stopped when claude is dead', watcher: 'dead', phase: 'started', ageMin: 10, claude: 'dead', want: { kind: 'end', end: 'stopped', kill: false } },
  { name: 'a dead watcher holds a started run under the limit while claude lives', watcher: 'dead', phase: 'started', ageMin: 10, claude: 'live', want: { kind: 'hold' } },
  { name: 'a dead watcher holds a started run under the limit while claude is unknown', watcher: 'dead', phase: 'started', ageMin: 10, claude: 'unknown', want: { kind: 'hold' } },
  { name: 'a dead watcher fails a started run at 60 min when claude lives', watcher: 'dead', phase: 'started', ageMin: 60, claude: 'live', want: { kind: 'end', end: 'failed', kill: true } },
  { name: 'a dead watcher marks a started run unknown at 60 min when claude is unknown', watcher: 'dead', phase: 'started', ageMin: 60, claude: 'unknown', want: { kind: 'end', end: 'unknown', kill: false } },
  { name: 'a dead watcher ends a started run at 60 min as stopped when claude is dead', watcher: 'dead', phase: 'started', ageMin: 60, claude: 'dead', want: { kind: 'end', end: 'stopped', kill: false } },
];

describe('settleRun', () => {
  it.each(SETTLE_ROWS)('$name', ({ watcher, phase, ageMin, claude, want }) => {
    expect(settleRun(runOf(phase, ageMin), watcher, () => claude, T)).toMatchObject(want);
  });

  it('a live watcher is never asked about claude, so no other process settles its run', () => {
    let asked = false;
    const settlement = settleRun(runOf('started', 120), 'live', () => {
      asked = true;
      return 'dead';
    }, T);
    expect(settlement).toEqual({ kind: 'hold' });
    expect(asked).toBe(false);
  });
});

describe('retention and the cap', () => {
  it('a row younger than 48 h survives a cap that drops older rows', () => {
    const j = journal();
    const recent = copying('keep', T - 30 * HOUR, 'pr:1');
    const old = Array.from({ length: 900 }, (_, index) => copying(`old${index}`, T - 100 * HOUR, `pr:${index + 2}`));
    j.write([recent, ...old]);

    const runs = rowsInFile().map((row) => (row as Copying).run);
    expect(runs).toHaveLength(401);
    expect(runs[0]).toBe('keep');
    expect(runs.slice(1)).toEqual(Array.from({ length: 400 }, (_, index) => `old${index + 500}`));
  });
});
