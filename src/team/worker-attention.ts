import type { TeamSnapshotV2 } from './runtime-v2.js';
import type { ProviderStateRecord } from './provider-state.js';

type SnapshotWorker = TeamSnapshotV2['workers'][number];
type SnapshotTasks = TeamSnapshotV2['tasks'];
type SnapshotTask = SnapshotTasks['items'][number];

export type WorkerAttentionKind =
  | 'dead'
  | 'waiting'
  | 'provider_error'
  | 'blocked'
  | 'remote_disconnected'
  | 'remote_work_held'
  | 'not_reporting'
  | 'silent';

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
const REMOTE_DISCONNECTED_MS = 10 * MINUTE_MS;
/** Labels the held-branch text in a reason. */
const HELD_PREFIX = 'branch held: ';

/** A worker stopped on purpose by a sleep or a parked record is not dead, whatever its provider reports. */
export function isWorkerDead(worker: SnapshotWorker): boolean {
  if (worker.stoppedOnPurpose) return false;
  return worker.providerLiveness === 'dead' || (worker.liveness === 'dead' && worker.providerLiveness !== 'alive');
}

/** The worker's open tasks: owned by it, or unowned and listed in its assignedTasks. */
export function openTasks(worker: SnapshotWorker, tasks: SnapshotTasks): SnapshotTask[] {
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

/** Worker-written JSON may hold any type; only a non-empty string counts as text. */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * When the worker last wrote its status; null without a valid time. The heartbeat is left out: workers send one every few
 * minutes, and it stamps last_turn_at even when nothing was done. A time after now is kept as written, and
 * formatWorkerAttention shows it as unknown.
 */
function lastStatusMs(worker: SnapshotWorker): number | null {
  const time = Date.parse(textOrNull(worker.status.updated_at) ?? '');
  return Number.isNaN(time) ? null : time;
}

/**
 * When the silence clock of a worker starts, in ms: its last screen change, or the start of a connected remote link
 * when that is later (the link came back after a reconnect). NaN without a valid screen time.
 */
export function silenceStartMs(worker: SnapshotWorker): number {
  const unchanged = Date.parse(textOrNull(worker.unchangedSince) ?? '');
  if (Number.isNaN(unchanged)) return Number.NaN;
  const link = worker.remoteLink;
  const linked = link?.state === 'connected' ? Date.parse(link.since) : Number.NaN;
  return Number.isNaN(linked) ? unchanged : Math.max(unchanged, linked);
}

/** The provider's reason in parentheses, or nothing when the state gives none. */
function reasonSuffix(state: ProviderStateRecord): string {
  return state.reason ? ` (${state.reason})` : '';
}

/**
 * A waiting record older than the silence threshold no longer holds the worker's attention: the screen checks decide again.
 * A choice dialog never ages, and a threshold of 0 or less turns the aging off.
 */
function waitingIsStale(state: ProviderStateRecord, now: number, silenceMs: number): boolean {
  if (state.reason === 'choice_dialog' || silenceMs <= 0) return false;
  const since = textOrNull(state.updated_at);
  return since !== null && now - Date.parse(since) > silenceMs;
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
  const unchangedSince = textOrNull(worker.unchangedSince);
  const idleMs = unchangedSince === null ? Number.NaN : now - Date.parse(unchangedSince);
  const providerState = worker.providerState;

  if (isWorkerDead(worker) && open.length > 0) {
    // A held branch ends the reason: the leader removes its cause before the worker is recovered.
    const held = textOrNull(worker.remoteLink?.held);
    return {
      worker: worker.name,
      kind: 'dead',
      reason: held === null ? 'the worker process has exited' : `the worker process has exited; ${HELD_PREFIX}${held}`,
      since: unchangedSince,
      task_ids: open,
      key: `dead:${worker.name}:${open.join(',')}`,
    };
  }

  // Reported with or without an open task: the provider is stuck on a question the leader must answer.
  if (providerState?.state === 'waiting' && !waitingIsStale(providerState, now, silenceMs)) {
    // A choice dialog keeps one key per turn: its record is rewritten while the dialog stays open.
    // Any other question keys on its record time, so a second question in the same turn is a new wait for the leader.
    const marker =
      (providerState.reason === 'choice_dialog' ? textOrNull(providerState.turn_id) : null) ??
      textOrNull(providerState.updated_at) ??
      '';
    return {
      worker: worker.name,
      kind: 'waiting',
      reason: `${providerState.provider} is waiting for an answer${reasonSuffix(providerState)}`,
      since: textOrNull(providerState.updated_at),
      task_ids: open,
      key: `waiting:${worker.name}:${marker}`,
    };
  }

  // The recorded error wins over a failed provider state: it names the error and keeps the entry it had before.
  if (worker.providerFailure && open.length > 0) {
    const { error, at, resetsAt } = worker.providerFailure;
    // Only a Codex limit record carries resetsAt: a time, or null when the reset time is unknown.
    const reset = resetsAt === undefined ? '' : resetsAt === null ? '; reset time unknown' : `; resets at ${resetsAt}`;
    return {
      worker: worker.name,
      kind: 'provider_error',
      reason: `the provider returned ${error}${reset}`,
      since: at,
      task_ids: open,
      // The time is part of the key: a repeated error is a new record, and a new record must end the wait again.
      key: `provider_error:${worker.name}:${error}:${at}`,
    };
  }

  // Without a recorded error, a failed turn is reported with the same provider_error kind. A worker stopped by its input or a signal
  // did not fail a turn.
  if (providerState?.state === 'failed' && providerState.reason !== 'worker_stopped' && open.length > 0) {
    return {
      worker: worker.name,
      kind: 'provider_error',
      reason: `the last ${providerState.provider} turn failed${reasonSuffix(providerState)}`,
      since: providerState.updated_at,
      task_ids: open,
      key: `provider_error:${worker.name}:${providerState.updated_at}`,
    };
  }

  const { state, reason, updated_at } = worker.status;
  if ((state === 'blocked' || state === 'failed') && open.length > 0) {
    const blockedReason = textOrNull(reason) ?? `the worker reported ${state} without a reason`;
    return {
      worker: worker.name,
      kind: 'blocked',
      reason: blockedReason,
      since: textOrNull(updated_at),
      task_ids: open,
      key: `blocked:${worker.name}:${blockedReason}`,
    };
  }

  // While the link reconnects, the worker may keep working on its host, so the link is the problem here, not a stall or silence.
  // An ended link means the sync stopped, not necessarily the agent: the agent on the host may still work, so the entry stays until the worker is recovered.
  // A held branch of an ended link is named first: formatWorkerAttention cuts the reason, and the held branch is what the leader must fix.
  const link = worker.remoteLink;
  const linkDown = link?.state === 'reconnecting' || link?.state === 'ended';
  if (link && linkDown && open.length > 0 && now - Date.parse(link.since) >= REMOTE_DISCONNECTED_MS) {
    const minutes = Math.floor((now - Date.parse(link.since)) / MINUTE_MS);
    const held =
      link.state === 'ended' && link.held !== undefined
        ? `${HELD_PREFIX}${link.held}; `
        : '';
    return {
      worker: worker.name,
      kind: 'remote_disconnected',
      reason:
        link.state === 'ended'
          ? `${held}the remote link to ${link.host} ended ${minutes}m ago and the worker still has open tasks; its agent on the host may still be working`
          : `the remote link to ${link.host} has been down for ${minutes}m`,
      since: link.since,
      task_ids: open,
      key: `remote_disconnected:${worker.name}`,
    };
  }

  // The link is up or has ended with its work still open, but the leader's worker branch does not take the worker's commits,
  // so the work is held until someone fixes it. A dead worker has already returned above, so its entry is not replaced here.
  if ((link?.state === 'connected' || link?.state === 'ended') && link.held !== undefined && open.length > 0) {
    return {
      worker: worker.name,
      kind: 'remote_work_held',
      reason: link.held,
      since: link.since,
      task_ids: open,
      key: `remote_work_held:${worker.name}:${link.held}`,
    };
  }

  if (worker.stallReason && unchangedSince !== null && !linkDown) {
    const taskIds = worker.stallReason === 'missing_dependency' ? open : workable;
    if (idleMs >= stallGraceMs && taskIds.length > 0) {
      // Stale reports use the screen clock: a heartbeat-only refresh does not move
      // unchangedSince (the runtime-v2 digest leaves out last_turn_at), so report times
      // are not used here. Other reasons keep the time of the last status write, unless
      // the screen change was observed between two reads and is newer than that write.
      const lastReport = worker.stallReason === 'stale_or_missing_worker_reports' ? null : lastStatusMs(worker);
      return {
        worker: worker.name,
        kind: 'not_reporting',
        reason: textOrNull(worker.stallDetail) ?? worker.stallReason,
        since:
          lastReport === null || (worker.unchangedObserved === true && Date.parse(unchangedSince) > lastReport)
            ? unchangedSince
            : new Date(lastReport).toISOString(),
        task_ids: taskIds,
        key: `not_reporting:${worker.name}:${worker.stallReason}`,
      };
    }
  }

  const silentSince = silenceStartMs(worker);
  if (
    worker.liveness === 'alive' &&
    !worker.stallReason &&
    !linkDown &&
    silenceMs > 0 &&
    now - silentSince >= silenceMs &&
    workable.length > 0
  ) {
    return {
      worker: worker.name,
      kind: 'silent',
      reason: `no change on screen for ${Math.floor((now - silentSince) / MINUTE_MS)}m`,
      since: new Date(silentSince).toISOString(),
      task_ids: workable,
      key: `silent:${worker.name}`,
    };
  }

  return null;
}

/** At most one entry per worker, chosen in the order dead, waiting, provider_error, blocked, remote_disconnected, remote_work_held, not_reporting, silent. */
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

/** The end of an OSC string after `start`, or -1 when no terminator follows. */
function oscSequenceEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x07 || code === 0x9c) return i + 1;
    if (code === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
  }
  return -1;
}

// One pass over the text: a lazy regex rescans the rest for every unterminated
// opener, so repeated "\x1b]" took quadratic time. An unterminated opener is
// dropped alone, leaving the rest to the generic escape and control cleanup.
function stripOscSequences(text: string): string {
  let out = '';
  let i = 0;
  let terminatorAhead = true;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const escapedOsc = code === 0x1b && text.charCodeAt(i + 1) === 0x5d;
    if (!escapedOsc && code !== 0x9d) {
      out += text[i];
      i += 1;
      continue;
    }
    const contentStart = i + (escapedOsc ? 2 : 1);
    if (terminatorAhead) {
      const end = oscSequenceEnd(text, contentStart);
      if (end >= 0) {
        i = end;
        continue;
      }
      terminatorAhead = false;
    }
    i = contentStart;
  }
  return out;
}

/** Remove terminal escape sequences and control bytes from worker-provided text. */
function stripTerminalControls(text: string): string {
  return stripOscSequences(text)
    .replace(/(?:\x1b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[ -/]*[0-~]/g, '')
    .replace(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/g, '');
}

/** One line for `omc team status` and `wait`. */
export function formatWorkerAttention(entry: WorkerAttention, now: number = Date.now()): string {
  // The time comes from the worker's file and Date.parse() ignores some extra text, so the parsed time is printed.
  const sinceMs = Date.parse(stripTerminalControls(entry.since ?? '').trim());
  // A time after now is not a real report time: it is shown as unknown, like a missing one, with no duration.
  const known = Number.isFinite(sinceMs) && sinceMs <= now;
  const since = known ? new Date(sinceMs).toISOString() : 'unknown';
  const parts = [
    'attention',
    `worker=${entry.worker}`,
    `kind=${entry.kind}`,
    `tasks=${entry.task_ids.length}`,
    `since=${since}`,
  ];
  if (known) parts.push(`for=${Math.floor((now - sinceMs) / MINUTE_MS)}m`);
  const reason = stripTerminalControls(entry.reason)
    .replace(/\s/g, ' ')
    .replace(/"/g, "'")
    .slice(0, REASON_MAX_LENGTH);
  parts.push(`reason="${reason}"`);
  return parts.join(' ');
}
