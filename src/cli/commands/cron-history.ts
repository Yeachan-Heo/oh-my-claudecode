/**
 * The run history of a scripted cron job (`.omc/cron/<name>.history.jsonl`). A run writes `started`, then `finished` with its
 * status. A scheduled time that passed with no run is written as `missed` by the next run, and `omc cron list` reports the
 * missed times of the last week. The cost ledger (`<name>.runs.jsonl`, cron-wake.ts) is a separate file with other rows.
 */

import { appendBoundedJsonl, readJsonlRows } from '../../lib/bounded-jsonl.js';
import { type CronSpec, nextFireUntil, parseCron } from '../../lib/cron-schedule.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Missed times are reported for this many days; older `missed` rows are dropped from the file. */
export const MISSED_WINDOW_DAYS = 7;
/** A scheduled time this close to now may belong to a run that is still starting, so it is not reported missed yet. */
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
  /** The job's `wake.until`, when it has one: nothing is scheduled after it. */
  wakeUntil?: string;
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

/**
 * The scheduled fires of `expr` after `after` and not after `until`, searched over at most the last MISSED_WINDOW_DAYS before
 * `until`. Null when there is none, or when `expr` does not parse.
 */
export function missedFires(expr: string, after: Date, until: Date): MissedFires | null {
  let spec: CronSpec;
  try {
    spec = parseCron(expr);
  } catch {
    return null;
  }
  const window = new Date(Math.max(after.getTime(), until.getTime() - MISSED_WINDOW_DAYS * DAY_MS));
  let count = 0;
  let first: Date | null = null;
  let last: Date | null = null;
  for (let fire = nextFireUntil(spec, window, until); fire !== null; fire = nextFireUntil(spec, fire, until)) {
    first ??= fire;
    last = fire;
    count += 1;
  }
  return first && last ? { count, first, last } : null;
}

/**
 * Books one row. Missed rows older than the window and the rows past the cap are dropped (appendBoundedJsonl); a row that cannot
 * be written throws.
 */
export function appendHistoryRow(file: string, row: CronHistoryRow): void {
  appendBoundedJsonl(file, row, {
    keep: HISTORY_KEEP,
    retain: (value) => {
      const kept = toHistoryRow(value);
      return kept?.event === 'missed' && Date.parse(kept.at) >= Date.now() - MISSED_WINDOW_DAYS * DAY_MS;
    },
  });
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

/** Scheduled times after the last run start, or after `addedAt` when that is later or no run has started; none without either. */
function periodMissed(rows: CronHistoryRow[], timing: JobTiming, end: Date): MissedFires | null {
  const starts = [timeOf(lastStarted(rows)?.at), timeOf(timing.addedAt)].filter((ms): ms is number => ms !== undefined);
  if (starts.length === 0) return null;
  return missedFires(timing.cron, new Date(Math.max(...starts)), end);
}

/** The scheduled runs since the last run start that did not happen, up to the grace point before `now`; read by a run before it starts. */
export function unrecordedRuns(rows: CronHistoryRow[], timing: JobTiming, now: Date): MissedFires | null {
  return periodMissed(rows, timing, new Date(now.getTime() - MISSED_GRACE_MS));
}

/**
 * The missed runs `list` reports: the `missed` rows of the last week and the scheduled runs since the last run start, up to the
 * grace point and never past `wake.until`. Rows from before `addedAt` are not counted.
 */
export function missedRuns(rows: CronHistoryRow[], timing: JobTiming, now: Date): MissedRuns | null {
  const endMs = Math.min(now.getTime() - MISSED_GRACE_MS, timeOf(timing.wakeUntil) ?? Number.POSITIVE_INFINITY);
  const floor = now.getTime() - MISSED_WINDOW_DAYS * DAY_MS;
  const addedMs = timeOf(timing.addedAt);
  const recorded = rows.flatMap((row) => {
    if (row.event !== 'missed') return [];
    const at = Date.parse(row.at);
    if (at < floor || (addedMs !== undefined && at < addedMs)) return [];
    return [{ count: row.count, first: Date.parse(row.first), last: Date.parse(row.last) }];
  });
  const live = periodMissed(rows, timing, new Date(endMs));
  const parts = live ? [...recorded, { count: live.count, first: live.first.getTime(), last: live.last.getTime() }] : recorded;
  if (parts.length === 0) return null;
  return {
    count: parts.reduce((sum, part) => sum + part.count, 0),
    first: new Date(Math.min(...parts.map((part) => part.first))).toISOString(),
    last: new Date(Math.max(...parts.map((part) => part.last))).toISOString(),
  };
}
