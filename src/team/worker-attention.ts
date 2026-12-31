import type { TeamSnapshotV2 } from './runtime-v2.js';

type SnapshotWorker = TeamSnapshotV2['workers'][number];
type SnapshotTasks = TeamSnapshotV2['tasks'];
type SnapshotTask = SnapshotTasks['items'][number];

export type WorkerAttentionKind = 'dead' | 'provider_error' | 'blocked' | 'not_reporting' | 'silent';

export interface WorkerAttention {
  worker: string;
  kind: WorkerAttentionKind;
  reason: string;
  since: string | null;
  task_ids: string[];
  key: string;
}

export const DEFAULT_SILENCE_MS = 30 * 60_000;
export const STALL_GRACE_MS = 3 * 60_000;

const MINUTE_MS = 60_000;
const REASON_MAX_LENGTH = 300;
const OPEN_STATUSES: ReadonlySet<string> = new Set(['pending', 'blocked', 'in_progress']);

/** A worker stopped on purpose by a sleep or a parked record is not dead, whatever its provider reports. */
export function isWorkerDead(worker: SnapshotWorker): boolean {
  if (worker.stoppedOnPurpose) return false;
  return worker.providerLiveness === 'dead' || (worker.liveness === 'dead' && worker.providerLiveness !== 'alive');
}

/** The worker's open tasks: owned by it, or unowned and listed in its assignedTasks. */
function openTasks(worker: SnapshotWorker, tasks: SnapshotTasks): SnapshotTask[] {
  return tasks.items.filter(
    (task) =>
      OPEN_STATUSES.has(task.status) &&
      (task.owner ? task.owner === worker.name : worker.assignedTasks.includes(task.id)),
  );
}

/** Ids of the worker's open tasks that can be worked on now. */
export function workableTaskIds(worker: SnapshotWorker, tasks: SnapshotTasks): string[] {
  const completed = new Set(tasks.items.filter((task) => task.status === 'completed').map((task) => task.id));
  return openTasks(worker, tasks)
    .filter(
      (task) =>
        task.status === 'in_progress' ||
        (task.depends_on ?? task.blocked_by ?? []).every((id) => completed.has(id)),
    )
    .map((task) => task.id);
}

/** The later valid of the status and heartbeat timestamps, never after `now`. */
function lastReportMs(worker: SnapshotWorker, now: number): number | null {
  const times = [worker.status.updated_at, worker.heartbeat?.last_turn_at]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter(Number.isFinite);
  if (times.length === 0) return null;
  return Math.min(Math.max(...times), now);
}

function attentionFor(
  worker: SnapshotWorker,
  tasks: SnapshotTasks,
  timing: { now: number; silenceMs: number; stallGraceMs: number },
): WorkerAttention | null {
  // A stopped worker is neither dead, blocked, silent nor not reporting: it is stopped on purpose.
  if (worker.stoppedOnPurpose) return null;
  const { now, silenceMs, stallGraceMs } = timing;
  const open = openTasks(worker, tasks).map((task) => task.id);
  const workable = workableTaskIds(worker, tasks);
  // NaN when the screen has no valid unchangedSince; every comparison below is then false.
  const idleMs = now - (worker.unchangedSince === undefined ? Number.NaN : Date.parse(worker.unchangedSince));

  if (isWorkerDead(worker) && open.length > 0) {
    return {
      worker: worker.name,
      kind: 'dead',
      reason: 'the worker process has exited',
      since: worker.unchangedSince ?? null,
      task_ids: open,
      key: `dead:${worker.name}:${open.join(',')}`,
    };
  }

  const { state, reason, updated_at } = worker.status;
  if ((state === 'blocked' || state === 'failed') && open.length > 0) {
    const blockedReason = reason || `the worker reported ${state} without a reason`;
    return {
      worker: worker.name,
      kind: 'blocked',
      reason: blockedReason,
      since: updated_at || null,
      task_ids: open,
      key: `blocked:${worker.name}:${blockedReason}`,
    };
  }

  if (worker.stallReason && worker.unchangedSince) {
    const taskIds = worker.stallReason === 'missing_dependency' ? open : workable;
    if (idleMs >= stallGraceMs && taskIds.length > 0) {
      const lastReport = lastReportMs(worker, now);
      return {
        worker: worker.name,
        kind: 'not_reporting',
        reason: worker.stallDetail ?? worker.stallReason,
        since: lastReport === null ? (worker.unchangedSince ?? null) : new Date(lastReport).toISOString(),
        task_ids: taskIds,
        key: `not_reporting:${worker.name}:${worker.stallReason}`,
      };
    }
  }

  if (worker.liveness === 'alive' && !worker.stallReason && silenceMs > 0 && idleMs >= silenceMs && workable.length > 0) {
    return {
      worker: worker.name,
      kind: 'silent',
      reason: `no change on screen for ${Math.floor(idleMs / MINUTE_MS)}m`,
      since: worker.unchangedSince ?? null,
      task_ids: workable,
      key: `silent:${worker.name}`,
    };
  }

  return null;
}

/** At most one entry per worker, chosen in the order dead, blocked, not_reporting, silent. */
export function deriveWorkerAttention(
  snapshot: Pick<TeamSnapshotV2, 'workers' | 'tasks'>,
  options: { now?: number; silenceMs?: number; stallGraceMs?: number } = {},
): WorkerAttention[] {
  const timing = {
    now: options.now ?? Date.now(),
    silenceMs: options.silenceMs ?? DEFAULT_SILENCE_MS,
    stallGraceMs: options.stallGraceMs ?? STALL_GRACE_MS,
  };
  const entries: WorkerAttention[] = [];
  for (const worker of snapshot.workers) {
    const entry = attentionFor(worker, snapshot.tasks, timing);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** Remove terminal escape sequences and control bytes from worker-provided text. */
function stripTerminalControls(text: string): string {
  return text
    .replace(/(?:\x1b\]|\u009d)[\s\S]*?(?:\x07|\x1b\\|\u009c)/g, '')
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '')
    .replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '');
}

/** One line for `omc team status` and `wait`. */
export function formatWorkerAttention(entry: WorkerAttention, now: number = Date.now()): string {
  const sinceMs = entry.since === null ? Number.NaN : Date.parse(entry.since);
  const parts = [
    'attention',
    `worker=${entry.worker}`,
    `kind=${entry.kind}`,
    `tasks=${entry.task_ids.length}`,
    `since=${entry.since ?? 'unknown'}`,
  ];
  if (Number.isFinite(sinceMs)) parts.push(`for=${Math.max(0, Math.floor((now - sinceMs) / MINUTE_MS))}m`);
  const reason = stripTerminalControls(entry.reason)
    .replace(/\s/g, ' ')
    .replace(/"/g, "'")
    .slice(0, REASON_MAX_LENGTH);
  parts.push(`reason="${reason}"`);
  return parts.join(' ');
}
