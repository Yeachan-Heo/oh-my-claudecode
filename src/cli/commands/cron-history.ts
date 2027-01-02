/**
 * The run history of a scripted cron job (`.omc/cron/<name>.history.jsonl`). A run writes `started`, then `finished` with its
 * status. A scheduled time that passed with no run is written as `missed` by the next run, and `omc cron list` reports the
 * missed times of the last week. The cost ledger (`<name>.runs.jsonl`, cron-wake.ts) is a separate file with other rows.
 */

import { appendBoundedJsonl, readJsonlRows } from '../../lib/bounded-jsonl.js';
import { type CronSpec, nextFireUntil, parseCron } from '../../lib/cron-schedule.js';
import { parseSimpleCron } from './intake.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Missed times are reported for this many days; older `missed` rows are dropped from the file. */
export const MISSED_WINDOW_DAYS = 7;
/** The newest scheduled time within this long before now may be the one a run that is starting now serves, so it is not reported missed. */
export const MISSED_GRACE_MS = 120_000;
/** Slack over a job's time limit before a `started` row with no `finished` row counts as interrupted. */
const INTERRUPT_SLACK_MS = 660_000;
const HISTORY_KEEP = 400;
export const DETAIL_MAX_CHARS = 200;

const RUN_STATUSES = ['sent', 'saved', 'quiet', 'failed', 'undelivered', 'budget', 'skipped'] as const;
export type CronRunStatus = (typeof RUN_STATUSES)[number];

export type CronHistoryRow =
  | { event: 'started'; run: string; at: string }
  | { event: 'finished'; run: string; at: string; status: CronRunStatus; detail?: string }
  | { event: 'missed'; at: string; count: number; first: string; last: string };

/** The parts of a job that the scheduled times depend on. */
export interface JobTiming {
  cron: string;
  addedAt?: string;
  /** The job's `wake.until`, when it has one: a run at or after it does nothing, so no scheduled time at or after it is missed. */
  wakeUntil?: string;
  /** The host the job is registered on: Windows Task Scheduler sets no start time for an every-N-minutes task. */
  platform: NodeJS.Platform;
}

export interface MissedFires {
  count: number;
  first: Date;
  last: Date;
}

export interface LastRun {
  /** When the run started. */
  at: string;
  status: CronRunStatus | 'running' | 'interrupted';
  detail?: string;
}

export interface MissedRuns {
  count: number;
  first: string;
  last: string;
}

function isTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function isStatus(value: unknown): value is CronRunStatus {
  return (RUN_STATUSES as readonly unknown[]).includes(value);
}

/** One history row as written by this module; null for any other line, so a hand-edited row is skipped, not trusted. */
function toHistoryRow(value: unknown): CronHistoryRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  if (!isTime(r.at)) return null;
  const at = r.at;
  if (r.event === 'started' && typeof r.run === 'string') return { event: 'started', run: r.run, at };
  if (r.event === 'finished' && typeof r.run === 'string' && isStatus(r.status)) {
    const detail = typeof r.detail === 'string' ? { detail: r.detail } : {};
    return { event: 'finished', run: r.run, at, status: r.status, ...detail };
  }
  if (r.event === 'missed' && typeof r.count === 'number' && isTime(r.first) && isTime(r.last)) {
    return { event: 'missed', at, count: r.count, first: r.first, last: r.last };
  }
  return null;
}

/** Epoch ms of the first scheduled time after `after` that is not after `end`; null when there is none. */
type NextFire = (after: number, end: number) => number | null;

/**
 * The scheduled times of `timing` after `anchor`. A Windows MINUTE schedule has no start time, so its times are every N minutes from
 * the anchor; any other schedule follows its cron expression. Null when the expression does not parse.
 */
function scheduleOf(timing: JobTiming, anchor: number): NextFire | null {
  const minuteSchedule = timing.platform === 'win32' ? parseSimpleCron(timing.cron) : null;
  if (minuteSchedule?.kind === 'minutes') {
    const step = minuteSchedule.every * 60_000;
    return (after, end) => {
      const next = anchor + (Math.floor((after - anchor) / step) + 1) * step;
      return next <= end ? next : null;
    };
  }
  let spec: CronSpec;
  try {
    spec = parseCron(timing.cron);
  } catch {
    return null;
  }
  return (after, end) => nextFireUntil(spec, new Date(after), new Date(end))?.getTime() ?? null;
}

/** The scheduled times after `from` and not after `end` (epoch ms): their count, with the first and the last of them. */
function countFires(next: NextFire, from: number, end: number): MissedFires | null {
  let count = 0;
  let first: number | null = null;
  let last: number | null = null;
  for (let fire = next(from, end); fire !== null; fire = next(fire, end)) {
    first ??= fire;
    last = fire;
    count += 1;
  }
  return first !== null && last !== null ? { count, first: new Date(first), last: new Date(last) } : null;
}

/**
 * Books one row. Missed rows older than the window and the rows past the cap are dropped (appendBoundedJsonl); a row that cannot
 * be written throws. `when` is called under the file lock with the rows the file holds; false writes nothing.
 */
export function appendHistoryRow(file: string, row: CronHistoryRow, when?: (rows: unknown[]) => boolean): void {
  appendBoundedJsonl(file, row, {
    keep: HISTORY_KEEP,
    retain: (value) => {
      const kept = toHistoryRow(value);
      return kept?.event === 'missed' && Date.parse(kept.at) >= Date.now() - MISSED_WINDOW_DAYS * DAY_MS;
    },
    when,
  });
}

/**
 * Books a `missed` row unless the file already holds one with the same last time. Two runs that start together read the same gap
 * before either writes it, so the check is made under the lock, on the rows as they are then.
 */
export function appendMissedRow(file: string, row: Extract<CronHistoryRow, { event: 'missed' }>): void {
  appendHistoryRow(file, row, (rows) => !rows.some((value) => {
    const kept = toHistoryRow(value);
    return kept !== null && kept.event === 'missed' && kept.last === row.last;
  }));
}

/** The history rows of a job, oldest first. A line that is not a history row is skipped. */
export function readHistoryRows(file: string): CronHistoryRow[] {
  return readJsonlRows(file).flatMap((value) => {
    const row = toHistoryRow(value);
    return row ? [row] : [];
  });
}

type StartedRow = Extract<CronHistoryRow, { event: 'started' }>;
type FinishedRow = Extract<CronHistoryRow, { event: 'finished' }>;

function timeOf(text: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

function lastStarted(rows: CronHistoryRow[]): StartedRow | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row.event === 'started') return row;
  }
  return undefined;
}

/** The newest run: its status when it finished; `running` while its time limit allows, `interrupted` after that. */
export function lastRunOf(rows: CronHistoryRow[], timeoutSec: number, now: Date): LastRun | null {
  const started = lastStarted(rows);
  if (!started) return null;
  const finished = rows.find((row): row is FinishedRow => row.event === 'finished' && row.run === started.run);
  if (finished) {
    return { at: started.at, status: finished.status, ...(finished.detail === undefined ? {} : { detail: finished.detail }) };
  }
  const running = now.getTime() - Date.parse(started.at) <= timeoutSec * 1000 + INTERRUPT_SLACK_MS;
  return { at: started.at, status: running ? 'running' : 'interrupted' };
}

/**
 * The scheduled times after the anchor (the last run start, or addedAt when that is later or no run has started) that did not happen:
 * up to `now`, before `wake.until`, and within the last MISSED_WINDOW_DAYS before `now`. The newest of them is left out when it is
 * within MISSED_GRACE_MS of `now`, because the run that starts now serves it. None without an anchor.
 */
function periodMissed(rows: CronHistoryRow[], timing: JobTiming, now: Date): MissedFires | null {
  const starts = [timeOf(lastStarted(rows)?.at), timeOf(timing.addedAt)].filter((ms): ms is number => ms !== undefined);
  if (starts.length === 0) return null;
  const anchor = Math.max(...starts);
  const next = scheduleOf(timing, anchor);
  if (next === null) return null;
  const until = timeOf(timing.wakeUntil);
  // The last whole millisecond before `until`: a run at `until` does nothing, so that time is not missed.
  const end = Math.min(now.getTime(), until === undefined ? Number.POSITIVE_INFINITY : until - 1);
  const floor = now.getTime() - MISSED_WINDOW_DAYS * DAY_MS;
  const from = Math.max(anchor, floor);
  const fires = countFires(next, from, end);
  if (fires === null || fires.last.getTime() <= now.getTime() - MISSED_GRACE_MS) return fires;
  // Only the newest time is held back: the earlier ones had no run and stay missed.
  return countFires(next, from, fires.last.getTime() - 1);
}

/** The scheduled runs since the last run start that did not happen, up to `now` (see periodMissed); read by a run before it starts. */
export function unrecordedRuns(rows: CronHistoryRow[], timing: JobTiming, now: Date): MissedFires | null {
  return periodMissed(rows, timing, now);
}

/**
 * The missed runs `list` reports: the `missed` rows whose last time is in the last MISSED_WINDOW_DAYS before `now`, and the scheduled
 * runs since the last run start (see periodMissed). Rows written before `addedAt` are not counted.
 */
export function missedRuns(rows: CronHistoryRow[], timing: JobTiming, now: Date): MissedRuns | null {
  const floor = now.getTime() - MISSED_WINDOW_DAYS * DAY_MS;
  const addedMs = timeOf(timing.addedAt);
  const recorded = rows.flatMap((row) => {
    if (row.event !== 'missed') return [];
    const last = Date.parse(row.last);
    if (last < floor || (addedMs !== undefined && Date.parse(row.at) < addedMs)) return [];
    return [{ count: row.count, first: Date.parse(row.first), last }];
  });
  const live = periodMissed(rows, timing, now);
  const parts = live ? [...recorded, { count: live.count, first: live.first.getTime(), last: live.last.getTime() }] : recorded;
  if (parts.length === 0) return null;
  return {
    count: parts.reduce((sum, part) => sum + part.count, 0),
    first: new Date(Math.min(...parts.map((part) => part.first))).toISOString(),
    last: new Date(Math.max(...parts.map((part) => part.last))).toISOString(),
  };
}
