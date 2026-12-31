import type { TeamTaskFailure, TeamTaskFailureRecord, TeamTaskRetry } from '../types.js';

export const DEFAULT_TASK_FAILURE_LIMIT = 3;
export const MAX_RECORDED_FAILURES = 10;
export const MAX_FAILURE_REASON_CHARS = 500;

const MAX_TASK_FAILURE_LIMIT = 100;
const NO_REASON = 'no reason given';

type TaskWithFailureRecord = { failure_record?: unknown };

/**
 * Reads the failure record of a task. Malformed data never throws: a record that is
 * not an object reads as zeros and empty lists, and malformed fields are dropped or
 * replaced with values derived from the rest of the record.
 */
export function readTaskFailureRecord(task: TaskWithFailureRecord): TeamTaskFailureRecord {
  const raw = task.failure_record;
  if (!isRecord(raw)) return { count: 0, total: 0, failures: [], retries: [] };

  const failures = Array.isArray(raw.failures) ? raw.failures.flatMap(parseFailure) : [];
  const count = isCount(raw.count) ? raw.count : failures.length;
  const total = isCount(raw.total) ? raw.total : count;
  const retries = Array.isArray(raw.retries) ? raw.retries.flatMap(parseRetry) : [];
  const interruptions = parseInterruptions(raw.interruptions);
  return { count, total, failures, retries, ...(interruptions ? { interruptions } : {}) };
}

/** Returns the record with one more failure; the reason is normalized and only the newest failures are kept. */
export function recordTaskFailure(
  task: TaskWithFailureRecord,
  failure: { worker: string; reason: string; source: TeamTaskFailure['source']; at: string },
): TeamTaskFailureRecord {
  const previous = readTaskFailureRecord(task);
  const entry: TeamTaskFailure = {
    at: failure.at,
    worker: failure.worker,
    reason: normalizeReason(failure.reason),
    source: failure.source,
  };
  const failures = [...previous.failures, entry].slice(-MAX_RECORDED_FAILURES);
  return { ...previous, count: previous.count + 1, total: previous.total + 1, failures };
}

/** Returns the record with the interruption counted, unless the same recovery was already counted. */
export function recordTaskInterruption(task: TaskWithFailureRecord, recoveryId: string): TeamTaskFailureRecord {
  const previous = readTaskFailureRecord(task);
  if (previous.interruptions?.last_recovery_id === recoveryId) return previous;
  return {
    ...previous,
    interruptions: {
      count: (previous.interruptions?.count ?? 0) + 1,
      last_recovery_id: recoveryId,
    },
  };
}

export function isTaskBlockedAfterFailures(task: TaskWithFailureRecord, limit: number): boolean {
  return limit > 0 && readTaskFailureRecord(task).count >= limit;
}

/** Accepts an integer from 0 to 100; any other value means the default limit. */
export function resolveTaskFailureLimit(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_TASK_FAILURE_LIMIT
    ? value
    : DEFAULT_TASK_FAILURE_LIMIT;
}

function normalizeReason(reason: string): string {
  const oneLine = reason.replace(/\s+/g, ' ').trim();
  if (oneLine === '') return NO_REASON;
  return Array.from(oneLine).slice(0, MAX_FAILURE_REASON_CHARS).join('');
}

function parseFailure(value: unknown): TeamTaskFailure[] {
  if (!isRecord(value) || typeof value.reason !== 'string') return [];
  return [{
    at: typeof value.at === 'string' ? value.at : '',
    worker: typeof value.worker === 'string' ? value.worker : '',
    reason: value.reason,
    source: value.source === 'verdict' ? 'verdict' : 'worker',
  }];
}

function parseRetry(value: unknown): TeamTaskRetry[] {
  if (!isRecord(value) || typeof value.at !== 'string' || typeof value.worker !== 'string'
    || typeof value.after_failures !== 'number') return [];
  const retry: TeamTaskRetry = { at: value.at, worker: value.worker, after_failures: value.after_failures };
  if (typeof value.model === 'string') retry.model = value.model;
  if (typeof value.reasoning_effort === 'string') retry.reasoning_effort = value.reasoning_effort;
  if (typeof value.override_reason === 'string') retry.override_reason = value.override_reason;
  return [retry];
}

function parseInterruptions(value: unknown): { count: number; last_recovery_id: string } | undefined {
  if (!isRecord(value) || !isCount(value.count) || typeof value.last_recovery_id !== 'string') return undefined;
  return { count: value.count, last_recovery_id: value.last_recovery_id };
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
