/**
 * The run journal of event rules. rule-runs.jsonl is the only record of which event has a run, and in what state. A run writes a
 * `copying` row, then a `spawning` row, then a `started` row, and one `done` row. The rows are folded here into the state of the
 * events and the runs, and this module is the only one that reads them. A start is decided on the file as it is under the file lock.
 */
import { join } from 'node:path';
import { appendBoundedJsonl, readJsonlRows } from '../../lib/bounded-jsonl.js';
import { eventWatchStateDir } from '../event-watch/paths.js';
import type { ProcessId, ProcessState } from './processes.js';
import type { RuleEvent } from './types.js';

export const RUNS_KEEP = 400;
export const START_TRIES = 3;
export const MAX_SESSIONS = 2;
export const SESSION_LIMIT_MS = 60 * 60_000;
/** How long a run may stay open while its watcher is unknown, counted from its latest row, before it is settled. */
export const RUN_OPEN_LIMIT_MS = SESSION_LIMIT_MS + 60_000;
export const EVENT_MAX_AGE_MS = 24 * 60 * 60_000;
/** Rows younger than this are kept whatever the cap. */
export const ROW_KEEP_MS = 48 * 60 * 60_000;
/** The reason of a run that has only its spawning row: claude may have started, so the event is not run again. */
export const UNSTARTED_REASON = 'may not have started; it is not run again';

export interface EventRef {
  ruleId: string;
  rule: string;
  key: string;
  subject: string;
}

/** How a run ended. `ok`, `failed`, `stopped` and `unknown` are runs that claude ran or may have run. */
export type RunEnd = 'ok' | 'failed' | 'stopped' | 'unknown' | 'not-started' | 'cancelled';

/**
 * A row of rule-runs.jsonl. `waiting`, `expired`, `delivered` and `undelivered` concern an event; `delivered` is written after the event's
 * message is in the inbox of its session, and `undelivered` after each failed try to write it. The others concern a run, named by `run`.
 * `copying` is written before the copy of a session is made. `spawning` is written right before claude is started, and `started` once it has spawned, with
 * its pid and start identity. `done` closes a run. `truncated` and `gap` concern a repository. Rule rows carry `ruleId`, which the
 * rules are compared by; `rule` is the name, and `subject` (such as `#12`) is the pull request or commit, for display.
 */
export type RuleRow =
  | ({ type: 'waiting'; at: string; eventAt: string } & EventRef)
  | ({ type: 'copying'; at: string; run: string; watcher: ProcessId } & EventRef)
  | ({ type: 'spawning'; at: string; run: string } & EventRef)
  | ({
      type: 'started';
      at: string;
      run: string;
      title: string;
      sessionId: string;
      cwd: string;
      worktree: string | null;
      pid: number | null;
      start: string | null;
    } & EventRef)
  | { type: 'done'; at: string; run: string; end: RunEnd; reason: string | null; costUsd?: number }
  | ({ type: 'expired'; at: string } & EventRef)
  | ({ type: 'delivered'; at: string } & EventRef)
  | ({ type: 'undelivered'; at: string; reason: string } & EventRef)
  | { type: 'truncated'; at: string; repo: string; kind: RuleEvent }
  | { type: 'gap'; at: string; repo: string; from: string; to: string };

type Copying = Extract<RuleRow, { type: 'copying' }>;
type Spawning = Extract<RuleRow, { type: 'spawning' }>;
type PhaseRow = Extract<RuleRow, { type: 'copying' | 'spawning' | 'started' }>;

export interface RuleRun extends EventRef {
  readonly run: string;
  readonly phase: 'copying' | 'spawning' | 'started';
  /** The time of the first row of the run. */
  readonly openedAt: number;
  /** The time of the latest phase row of the run. */
  readonly lastAt: number;
  /** The watcher that made the copy, from its copying row. */
  readonly watcher: ProcessId | null;
  readonly started: Extract<RuleRow, { type: 'started' }> | null;
  readonly done: Extract<RuleRow, { type: 'done' }> | null;
}

export interface RuleState {
  /** The runs by run id. */
  readonly runs: Map<string, RuleRun>;
  /** The latest waiting row of each event, by eventId. */
  readonly waiting: Map<string, Extract<RuleRow, { type: 'waiting' }>>;
  /** The events that expired, by eventId. */
  readonly expired: Set<string>;
  /** The events whose message was written to a session's inbox, by eventId. */
  readonly delivered: Set<string>;
  /** The failed tries to write each event's message to its session's inbox, by eventId. */
  readonly undelivered: Map<string, number>;
}

export type Admission = 'start' | 'open' | 'closed' | 'limit' | 'full';

/** What a flush did: `wrote` when rows that waited were written now, `idle` when none waited, `waiting` when some still do. */
export type FlushReport = 'wrote' | 'idle' | 'waiting';

export type Settlement = { kind: 'hold' } | { kind: 'end'; end: RunEnd; reason: string; kill: boolean };

export interface RunJournal {
  /** The rows of the file followed by the rows still waiting to be written. Throws when the file cannot be read. */
  rows(): RuleRow[];
  /** The state folded from `rows()`. */
  read(): RuleState;
  /** Decides, under the lock, whether the event may start, and writes its copying row when it may. Throws when a write fails. */
  reserve(row: Copying, maxRunsPerDay: number): Admission;
  /** Writes the spawning row unless the run has been closed. Throws when a write fails. */
  commitSpawn(row: Spawning): boolean;
  /** Writes the rows, in order. Never throws: rows that cannot be written wait for the next flush. True when no row waits afterwards. */
  write(rows: readonly RuleRow[]): boolean;
  /** Writes the waiting rows and reports what became of them. Never throws. */
  flushReport(): FlushReport;
  /** Writes the waiting rows. False: some rows still wait. Never throws. */
  flush(): boolean;
}

const PHASE_RANK: Record<PhaseRow['type'], number> = { copying: 0, spawning: 1, started: 2 };

/** The ends after which the event is done: claude ran, or may have run. */
const RAN: ReadonlySet<RunEnd> = new Set<RunEnd>(['ok', 'failed', 'stopped', 'unknown']);

export function ruleRunsFile(dir: string = eventWatchStateDir()): string {
  return join(dir, 'rule-runs.jsonl');
}

export function eventId(ref: Pick<EventRef, 'ruleId' | 'key'>): string {
  return `${ref.ruleId}\n${ref.key}`;
}

/** Folds the rows in file order. A phase never goes back, the first `done` of a run wins, and a repeated row changes nothing. */
export function foldRows(rows: readonly RuleRow[]): RuleState {
  const runs = new Map<string, RuleRun>();
  const waiting = new Map<string, Extract<RuleRow, { type: 'waiting' }>>();
  const expired = new Set<string>();
  const delivered = new Set<string>();
  const undelivered = new Map<string, number>();
  for (const row of rows) {
    if (row.type === 'waiting') {
      waiting.set(eventId(row), row);
    } else if (row.type === 'expired') {
      expired.add(eventId(row));
    } else if (row.type === 'delivered') {
      delivered.add(eventId(row));
    } else if (row.type === 'undelivered') {
      undelivered.set(eventId(row), (undelivered.get(eventId(row)) ?? 0) + 1);
    } else if (row.type === 'done') {
      const run = runs.get(row.run);
      if (run !== undefined && run.done === null) runs.set(row.run, { ...run, done: row });
    } else if (row.type === 'copying' || row.type === 'spawning' || row.type === 'started') {
      runs.set(row.run, advance(runs.get(row.run), row));
    }
  }
  return { runs, waiting, expired, delivered, undelivered };
}

function advance(prev: RuleRun | undefined, row: PhaseRow): RuleRun {
  const at = Date.parse(row.at);
  const base: RuleRun = prev ?? {
    ruleId: row.ruleId,
    rule: row.rule,
    key: row.key,
    subject: row.subject,
    run: row.run,
    phase: row.type,
    openedAt: at,
    lastAt: at,
    watcher: null,
    started: null,
    done: null,
  };
  return {
    ...base,
    phase: PHASE_RANK[row.type] > PHASE_RANK[base.phase] ? row.type : base.phase,
    openedAt: Math.min(base.openedAt, at),
    lastAt: Math.max(base.lastAt, at),
    watcher: base.watcher ?? (row.type === 'copying' ? row.watcher : null),
    started: base.started ?? (row.type === 'started' ? row : null),
  };
}

function runsOf(state: RuleState, ref: Pick<EventRef, 'ruleId' | 'key'>): RuleRun[] {
  const id = eventId(ref);
  return [...state.runs.values()].filter((run) => eventId(run) === id);
}

export function openRuns(state: RuleState): RuleRun[] {
  return [...state.runs.values()].filter((run) => run.done === null);
}

/** The runs of the event that ended as not-started. */
export function failedStarts(state: RuleState, ref: Pick<EventRef, 'ruleId' | 'key'>): number {
  return runsOf(state, ref).filter((run) => run.done?.end === 'not-started').length;
}

/** The failed tries to write the event's message to its session's inbox. */
export function failedDeliveries(state: RuleState, ref: Pick<EventRef, 'ruleId' | 'key'>): number {
  return state.undelivered.get(eventId(ref)) ?? 0;
}

/**
 * `closed`: the event expired, its message was delivered, a run ran, it failed to start {@link START_TRIES} times, or its message failed to
 * be written {@link START_TRIES} times. `open`: a run has no end yet. `free`: otherwise.
 */
export function eventState(state: RuleState, ref: Pick<EventRef, 'ruleId' | 'key'>): 'free' | 'open' | 'closed' {
  if (state.expired.has(eventId(ref)) || state.delivered.has(eventId(ref))) return 'closed';
  if (failedStarts(state, ref) >= START_TRIES) return 'closed';
  if (failedDeliveries(state, ref) >= START_TRIES) return 'closed';
  const runs = runsOf(state, ref);
  if (runs.some((run) => run.done !== null && RAN.has(run.done.end))) return 'closed';
  return runs.some((run) => run.done === null) ? 'open' : 'free';
}

/** The runs of each rule that count towards its limit for the local day of `now`: open runs and runs that ran. */
export function runsToday(state: RuleState, now: number): Map<string, number> {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const counts = new Map<string, number>();
  for (const run of state.runs.values()) {
    if (run.openedAt < day.getTime()) continue;
    if (run.done !== null && !RAN.has(run.done.end)) continue;
    counts.set(run.ruleId, (counts.get(run.ruleId) ?? 0) + 1);
  }
  return counts;
}

export function admission(state: RuleState, ref: EventRef, maxRunsPerDay: number, now: number): Admission {
  const event = eventState(state, ref);
  if (event === 'closed') return 'closed';
  if (event === 'open') return 'open';
  if (openRuns(state).length >= MAX_SESSIONS) return 'full';
  if ((runsToday(state, now).get(ref.ruleId) ?? 0) >= maxRunsPerDay) return 'limit';
  return 'start';
}

/** Whether a run that ended this way gets a notice. `earlierFailedStarts` counts the not-started runs of the event before this one. */
export function needsNotice(end: RunEnd, earlierFailedStarts: number): boolean {
  if (end === 'not-started') return earlierFailedStarts + 1 >= START_TRIES;
  return end === 'failed' || end === 'unknown';
}

/**
 * What becomes of a run that has no end. A live watcher owns its run and nobody else settles it. An unknown watcher is given
 * RUN_OPEN_LIMIT_MS before its run is settled. `claude` is asked only once the run has reached the session phase.
 */
export function settleRun(run: RuleRun, watcher: ProcessState, claude: () => ProcessState, now: number): Settlement {
  const age = now - run.lastAt;
  if (watcher === 'live' || (watcher === 'unknown' && age < RUN_OPEN_LIMIT_MS)) return { kind: 'hold' };
  if (run.phase === 'copying') {
    return { kind: 'end', end: 'cancelled', reason: 'the watcher stopped during the copy', kill: false };
  }
  if (run.phase === 'spawning') return { kind: 'end', end: 'unknown', reason: UNSTARTED_REASON, kill: false };
  const session = claude();
  if (session === 'dead') return { kind: 'end', end: 'stopped', reason: 'the watcher stopped while the session ran', kill: false };
  if (age < SESSION_LIMIT_MS) return { kind: 'hold' };
  if (session === 'live') return { kind: 'end', end: 'failed', reason: 'timed out after 60 min', kill: true };
  return {
    kind: 'end',
    end: 'unknown',
    reason: 'the session may still run after 60 min; it was not signaled',
    kill: false,
  };
}

/** A row is kept whatever the cap while it is younger than ROW_KEEP_MS. */
function keepRecent(now: number): (row: unknown) => boolean {
  return (row) => Date.parse((row as RuleRow).at) >= now - ROW_KEEP_MS;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createJournal(options: {
  dir?: string;
  clock?: () => number;
  log: (line: string) => void;
}): RunJournal {
  const file = ruleRunsFile(options.dir);
  const clock = options.clock ?? Date.now;
  let pending: RuleRow[] = [];

  function persist(rows: readonly object[], when: (existing: unknown[]) => boolean): boolean {
    return appendBoundedJsonl(file, rows, { keep: RUNS_KEEP, retain: keepRecent(clock()), durable: true, when });
  }

  function flushReport(): FlushReport {
    if (pending.length === 0) return 'idle';
    try {
      persist(pending, () => true);
    } catch (error) {
      options.log(`[event-rules] ${file} cannot be written: ${messageOf(error)}`);
      return 'waiting';
    }
    pending = [];
    return 'wrote';
  }

  function flush(): boolean {
    return flushReport() !== 'waiting';
  }

  /** A start or a commit waits for the rows still pending: until they are written, nothing new is decided. */
  function requireFlushed(): void {
    if (!flush()) throw new Error(`${file} has rows that cannot be written yet`);
  }

  function rows(): RuleRow[] {
    return [...(readJsonlRows(file) as RuleRow[]), ...pending];
  }

  function reserve(row: Copying, maxRunsPerDay: number): Admission {
    requireFlushed();
    const verdict: { value: Admission | null } = { value: null };
    persist([row], (existing) => {
      verdict.value = admission(foldRows(existing as RuleRow[]), row, maxRunsPerDay, clock());
      return verdict.value === 'start';
    });
    if (verdict.value === null) throw new Error(`${file}: the admission was not decided`);
    return verdict.value;
  }

  function commitSpawn(row: Spawning): boolean {
    requireFlushed();
    return persist([row], (existing) => {
      const run = foldRows(existing as RuleRow[]).runs.get(row.run);
      return run === undefined || run.done === null;
    });
  }

  function write(incoming: readonly RuleRow[]): boolean {
    pending.push(...incoming);
    return flush();
  }

  return {
    rows,
    read: () => foldRows(rows()),
    reserve,
    commitSpawn,
    write,
    flushReport,
    flush,
  };
}
