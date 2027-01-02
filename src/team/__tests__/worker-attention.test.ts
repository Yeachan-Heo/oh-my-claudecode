import { describe, expect, it } from 'vitest';
import type { TeamSnapshotV2 } from '../runtime-v2.js';
import { reconcileWithPane, type ProviderStateRecord } from '../provider-state.js';
import type { TeamTask } from '../types.js';
import {
  deriveWorkerAttention,
  formatWorkerAttention,
  isWorkerDead,
  workableTaskIds,
  type WorkerAttention,
} from '../worker-attention.js';

type SnapshotWorker = TeamSnapshotV2['workers'][number];

const NOW = Date.parse('2026-12-30T21:00:00.000Z');
const MINUTE_MS = 60_000;
const minutesAgo = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function worker(overrides: Partial<SnapshotWorker> & Pick<SnapshotWorker, 'name'>): SnapshotWorker {
  return {
    alive: true,
    liveness: 'alive',
    providerLiveness: 'alive',
    status: { state: 'working', updated_at: minutesAgo(1) },
    heartbeat: null,
    assignedTasks: [],
    turnsWithoutProgress: 0,
    ...overrides,
  };
}

function task(id: string, status: TeamTask['status'], extra: Partial<TeamTask> = {}): TeamTask {
  return { id, subject: `task ${id}`, description: '', status, created_at: minutesAgo(120), ...extra };
}

function snapshotOf(
  workers: SnapshotWorker[],
  items: TeamTask[],
): Pick<TeamSnapshotV2, 'workers' | 'tasks'> {
  const count = (status: TeamTask['status']) => items.filter((item) => item.status === status).length;
  return {
    workers,
    tasks: {
      total: items.length,
      pending: count('pending'),
      blocked: count('blocked'),
      in_progress: count('in_progress'),
      completed: count('completed'),
      failed: count('failed'),
      items,
    },
  };
}

describe('deriveWorkerAttention', () => {
  it('dead row: the process exited while it still has an open task', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', liveness: 'dead', providerLiveness: 'dead', assignedTasks: ['1'], unchangedSince: minutesAgo(5) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'dead',
        reason: 'the worker process has exited',
        since: minutesAgo(5),
        task_ids: ['1'],
        key: 'dead:worker-1::1',
      },
    ]);
  });

  it('blocked row: the worker reported blocked with a reason', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', status: { state: 'blocked', reason: 'needs API decision', updated_at: minutesAgo(10) }, assignedTasks: ['2'] })],
      [task('2', 'blocked', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'blocked',
        reason: 'needs API decision',
        since: minutesAgo(10),
        task_ids: ['2'],
        key: `blocked:worker-2:needs API decision:${minutesAgo(10)}`,
      },
    ]);
  });

  it('blocked row: a failed report without a reason or time gets the fixed text and no since', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', status: { state: 'failed', updated_at: '' }, assignedTasks: ['2'] })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'blocked',
        reason: 'the worker reported failed without a reason',
        since: null,
        task_ids: ['2'],
        key: 'blocked:worker-2:the worker reported failed without a reason:',
      },
    ]);
  });

  it('not_reporting row: the screen has stalled, and the worker reports nothing new', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-3',
          stallReason: 'no_work_start_evidence',
          stallDetail: 'worker-3 has not started task 4',
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(12) },
          heartbeat: { pid: 1, last_turn_at: minutesAgo(15), turn_count: 3, alive: true },
          assignedTasks: ['4'],
        }),
      ],
      [task('4', 'pending', { owner: 'worker-3' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-3',
        kind: 'not_reporting',
        reason: 'worker-3 has not started task 4',
        since: minutesAgo(12),
        task_ids: ['4'],
        key: 'not_reporting:worker-3:no_work_start_evidence',
      },
    ]);
  });

  it('not_reporting row: without a stallDetail, the stall reason is the reason text', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-15',
          stallReason: 'no_work_start_evidence',
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(12) },
          assignedTasks: ['17'],
        }),
      ],
      [task('17', 'pending', { owner: 'worker-15' })],
    );
    const entries = deriveWorkerAttention(snapshot, { now: NOW });
    expect(entries).toEqual([
      {
        worker: 'worker-15',
        kind: 'not_reporting',
        reason: 'no_work_start_evidence',
        since: minutesAgo(12),
        task_ids: ['17'],
        key: 'not_reporting:worker-15:no_work_start_evidence',
      },
    ]);
    expect(formatWorkerAttention(entries[0], NOW)).toBe(
      `attention worker=worker-15 kind=not_reporting tasks=1 since=${minutesAgo(12)} for=12m reason="no_work_start_evidence"`,
    );
  });

  it('not_reporting row: a missing dependency counts open tasks, not only workable ones', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-3b',
          stallReason: 'missing_dependency',
          stallDetail: 'task 5 waits for a missing task',
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(10) },
          assignedTasks: ['5'],
        }),
      ],
      [task('5', 'pending', { owner: 'worker-3b', depends_on: ['missing'] })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-3b',
        kind: 'not_reporting',
        reason: 'task 5 waits for a missing task',
        since: minutesAgo(10),
        task_ids: ['5'],
        key: 'not_reporting:worker-3b:missing_dependency',
      },
    ]);
  });

  it('silent row: the screen is unchanged for 31 minutes and the worker has runnable work', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-4', unchangedSince: minutesAgo(31), status: { state: 'working', updated_at: minutesAgo(31) }, assignedTasks: ['5'] })],
      [task('5', 'in_progress', { owner: 'worker-4' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-4',
        kind: 'silent',
        reason: 'no change on screen for 31m',
        since: minutesAgo(31),
        task_ids: ['5'],
        key: 'silent:worker-4',
      },
    ]);
  });

  it('a dead worker with no open task gives no entry', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-5', liveness: 'dead', providerLiveness: 'dead', assignedTasks: ['6'] })],
      [task('6', 'completed', { owner: 'worker-5' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a worker whose liveness is unknown gives no entry, however long the screen is unchanged', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-6', liveness: 'unknown', providerLiveness: 'unknown', unchangedSince: minutesAgo(60), assignedTasks: ['7'] })],
      [task('7', 'in_progress', { owner: 'worker-6' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a dead worker that is also blocked gives only the dead entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-7',
          liveness: 'dead',
          providerLiveness: 'dead',
          status: { state: 'blocked', reason: 'waiting', updated_at: minutesAgo(5) },
          assignedTasks: ['8'],
        }),
      ],
      [task('8', 'in_progress', { owner: 'worker-7' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['dead']);
  });

  it('a worker stopped on purpose with an open in_progress task gives no entry, though its provider is dead', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-10', liveness: 'dead', providerLiveness: 'dead', stoppedOnPurpose: true, assignedTasks: ['11'] })],
      [task('11', 'in_progress', { owner: 'worker-10' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a worker stopped on purpose gives no silent entry either', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-10', unchangedSince: minutesAgo(40), stoppedOnPurpose: true, assignedTasks: ['11'] })],
      [task('11', 'in_progress', { owner: 'worker-10' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a screen unchanged for 29 minutes gives no entry; 30 minutes gives silent', () => {
    const snapshotAt = (minutes: number) =>
      snapshotOf(
        [worker({ name: 'worker-8', unchangedSince: minutesAgo(minutes), assignedTasks: ['9'] })],
        [task('9', 'in_progress', { owner: 'worker-8' })],
      );
    expect(deriveWorkerAttention(snapshotAt(29), { now: NOW })).toEqual([]);
    expect(deriveWorkerAttention(snapshotAt(30), { now: NOW })).toEqual([
      {
        worker: 'worker-8',
        kind: 'silent',
        reason: 'no change on screen for 30m',
        since: minutesAgo(30),
        task_ids: ['9'],
        key: 'silent:worker-8',
      },
    ]);
  });

  it('a positive silenceMs override sets the silence threshold', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-19', unchangedSince: minutesAgo(10), assignedTasks: ['21'] })],
      [task('21', 'in_progress', { owner: 'worker-19' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW, silenceMs: 20 * 60_000 })).toEqual([]);
    expect(deriveWorkerAttention(snapshot, { now: NOW, silenceMs: 5 * 60_000 })).toEqual([
      {
        worker: 'worker-19',
        kind: 'silent',
        reason: 'no change on screen for 10m',
        since: minutesAgo(10),
        task_ids: ['21'],
        key: 'silent:worker-19',
      },
    ]);
  });

  it.each([0, -1])('a nonpositive silenceMs (%i) disables silence detection', (silenceMs) => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-20', unchangedSince: minutesAgo(600), assignedTasks: ['22'] })],
      [task('22', 'in_progress', { owner: 'worker-20' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW, silenceMs })).toEqual([]);
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['silent']);
  });

  it('a pending task waiting on an unfinished dependency is not runnable until the dependency completes', () => {
    const waiting = snapshotOf(
      [worker({ name: 'worker-2', unchangedSince: minutesAgo(40), assignedTasks: ['3'] })],
      [task('2', 'in_progress', { owner: 'worker-1' }), task('3', 'pending', { owner: 'worker-2', depends_on: ['2'] })],
    );
    expect(deriveWorkerAttention(waiting, { now: NOW })).toEqual([]);

    const unblocked = snapshotOf(
      [worker({ name: 'worker-2', unchangedSince: minutesAgo(40), assignedTasks: ['3'] })],
      [task('2', 'completed', { owner: 'worker-1' }), task('3', 'pending', { owner: 'worker-2', depends_on: ['2'] })],
    );
    expect(deriveWorkerAttention(unblocked, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'silent',
        reason: 'no change on screen for 40m',
        since: minutesAgo(40),
        task_ids: ['3'],
        key: 'silent:worker-2',
      },
    ]);
  });

  it('dead row: an unowned pending task listed in assignedTasks counts as an open task', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-10',
          liveness: 'dead',
          providerLiveness: 'dead',
          unchangedSince: minutesAgo(5),
          assignedTasks: ['11'],
        }),
      ],
      [task('11', 'pending')],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-10',
        kind: 'dead',
        reason: 'the worker process has exited',
        since: minutesAgo(5),
        task_ids: ['11'],
        key: 'dead:worker-10::11',
      },
    ]);
  });

  it('silent row: an unowned pending task listed in assignedTasks counts as runnable work', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-11',
          unchangedSince: minutesAgo(31),
          status: { state: 'working', updated_at: minutesAgo(31) },
          assignedTasks: ['12'],
        }),
      ],
      [task('12', 'pending')],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-11',
        kind: 'silent',
        reason: 'no change on screen for 31m',
        since: minutesAgo(31),
        task_ids: ['12'],
        key: 'silent:worker-11',
      },
    ]);
  });

  it('an unowned task listed in assignedTasks but owned by another worker gives no entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-12',
          unchangedSince: minutesAgo(31),
          status: { state: 'working', updated_at: minutesAgo(31) },
          assignedTasks: ['13'],
        }),
      ],
      [task('13', 'pending', { owner: 'worker-other' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('an unowned task that is not listed in assignedTasks gives no entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-13',
          unchangedSince: minutesAgo(31),
          status: { state: 'working', updated_at: minutesAgo(31) },
          assignedTasks: [],
        }),
      ],
      [task('14', 'pending')],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('an unowned listed task waits for its unfinished dependency before it counts as runnable work', () => {
    const waiting = snapshotOf(
      [worker({ name: 'worker-14', unchangedSince: minutesAgo(40), assignedTasks: ['16'] })],
      [task('15', 'in_progress', { owner: 'worker-1' }), task('16', 'pending', { depends_on: ['15'] })],
    );
    expect(deriveWorkerAttention(waiting, { now: NOW })).toEqual([]);

    const unblocked = snapshotOf(
      [worker({ name: 'worker-14', unchangedSince: minutesAgo(40), assignedTasks: ['16'] })],
      [task('15', 'completed', { owner: 'worker-1' }), task('16', 'pending', { depends_on: ['15'] })],
    );
    expect(deriveWorkerAttention(unblocked, { now: NOW })).toEqual([
      {
        worker: 'worker-14',
        kind: 'silent',
        reason: 'no change on screen for 40m',
        since: minutesAgo(40),
        task_ids: ['16'],
        key: 'silent:worker-14',
      },
    ]);
  });

  it('a first read keeps the old report time, but the grace period counts from the screen', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-9',
          stallReason: 'no_meaningful_turn_progress',
          stallDetail: 'no turn progress',
          unchangedSince: minutesAgo(0),
          status: { state: 'working', updated_at: minutesAgo(60) },
          assignedTasks: ['10'],
        }),
      ],
      [task('10', 'pending', { owner: 'worker-9' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW, stallGraceMs: 0 }).map((entry) => formatWorkerAttention(entry, NOW))).toEqual([
      `attention worker=worker-9 kind=not_reporting tasks=1 since=${minutesAgo(60)} for=60m reason="no turn progress"`,
    ]);
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  // Fails on the previous code: a numeric updated_at and reason passed through unchanged, and
  // formatWorkerAttention threw `text.replace is not a function` on the numeric since.
  it('blocked row: a numeric updated_at and reason from status.json fall back like missing ones', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-2',
          status: { state: 'blocked', reason: 42, updated_at: 1798584000000 } as unknown as SnapshotWorker['status'],
          assignedTasks: ['2'],
        }),
      ],
      [task('2', 'blocked', { owner: 'worker-2' })],
    );
    const entries = deriveWorkerAttention(snapshot, { now: NOW });
    expect(entries).toEqual([
      {
        worker: 'worker-2',
        kind: 'blocked',
        reason: 'the worker reported blocked without a reason',
        since: null,
        task_ids: ['2'],
        key: 'blocked:worker-2:the worker reported blocked without a reason:',
      },
    ]);
    expect(entries.map((entry) => formatWorkerAttention(entry, NOW))).toEqual([
      'attention worker=worker-2 kind=blocked tasks=1 since=unknown reason="the worker reported blocked without a reason"',
    ]);
  });

  it('not_reporting row: an observed screen change newer than the last status write is the time', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-21',
          stallReason: 'no_work_start_evidence',
          stallDetail: 'no turn progress',
          unchangedSince: minutesAgo(5),
          unchangedObserved: true,
          status: { state: 'idle', updated_at: minutesAgo(60) },
          assignedTasks: ['22'],
        }),
      ],
      [task('22', 'pending', { owner: 'worker-21' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.since)).toEqual([minutesAgo(5)]);
  });

  it('not_reporting row: an observed screen change older than the last status write keeps the status time', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-22',
          stallReason: 'no_work_start_evidence',
          stallDetail: 'no turn progress',
          unchangedSince: minutesAgo(30),
          unchangedObserved: true,
          status: { state: 'working', updated_at: minutesAgo(10) },
          assignedTasks: ['23'],
        }),
      ],
      [task('23', 'pending', { owner: 'worker-22' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.since)).toEqual([minutesAgo(10)]);
  });

  // Passes on the previous code too: it pins that no report falls back to the screen time.
  it('not_reporting row: with no report at all, the time is when the screen last changed', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-5',
          stallReason: 'stale_or_missing_worker_reports',
          stallDetail: 'pane is idle at prompt while status/heartbeat are stale or missing',
          unchangedSince: minutesAgo(10),
          status: { state: 'unknown', updated_at: '' },
          heartbeat: null,
          assignedTasks: ['6'],
        }),
      ],
      [task('6', 'pending', { owner: 'worker-5' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-5',
        kind: 'not_reporting',
        reason: 'pane is idle at prompt while status/heartbeat are stale or missing',
        since: minutesAgo(10),
        task_ids: ['6'],
        key: 'not_reporting:worker-5:stale_or_missing_worker_reports',
      },
    ]);
  });

  it('not_reporting row: a fresh heartbeat-only update does not advance the stale status clock', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-16',
          stallReason: 'stale_or_missing_worker_reports',
          stallDetail: 'pane is idle while status/heartbeat are stale or missing',
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(12) },
          heartbeat: { pid: 1, last_turn_at: minutesAgo(0), turn_count: 3, alive: true },
          assignedTasks: ['18'],
        }),
      ],
      [task('18', 'pending', { owner: 'worker-16' })],
    );
    const entries = deriveWorkerAttention(snapshot, { now: NOW });
    expect(entries).toEqual([
      {
        worker: 'worker-16',
        kind: 'not_reporting',
        reason: 'pane is idle while status/heartbeat are stale or missing',
        since: minutesAgo(10),
        task_ids: ['18'],
        key: 'not_reporting:worker-16:stale_or_missing_worker_reports',
      },
    ]);
    expect(formatWorkerAttention(entries[0], NOW)).toBe(
      `attention worker=worker-16 kind=not_reporting tasks=1 since=${minutesAgo(10)} for=10m reason="pane is idle while status/heartbeat are stale or missing"`,
    );
  });

  // Fails on the previous code: lastReportMs took min(status, heartbeat) = 43 min ago, so the
  // displayed clock was 43 min although the screen changed 3 min ago. The screen (unchangedSince)
  // is the clock for this reason; a heartbeat-only refresh does not move it.
  it('not_reporting row: stale reports use the screen clock, not the old status time', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-18',
          stallReason: 'stale_or_missing_worker_reports',
          stallDetail: 'pane is idle while status/heartbeat are stale or missing',
          unchangedSince: minutesAgo(3),
          status: { state: 'working', updated_at: minutesAgo(43) },
          heartbeat: { pid: 1, last_turn_at: minutesAgo(3), turn_count: 3, alive: true },
          assignedTasks: ['20'],
        }),
      ],
      [task('20', 'pending', { owner: 'worker-18' })],
    );
    const entries = deriveWorkerAttention(snapshot, { now: NOW });
    expect(entries).toEqual([
      {
        worker: 'worker-18',
        kind: 'not_reporting',
        reason: 'pane is idle while status/heartbeat are stale or missing',
        since: minutesAgo(3),
        task_ids: ['20'],
        key: 'not_reporting:worker-18:stale_or_missing_worker_reports',
      },
    ]);
    expect(formatWorkerAttention(entries[0], NOW)).toBe(
      `attention worker=worker-18 kind=not_reporting tasks=1 since=${minutesAgo(3)} for=3m reason="pane is idle while status/heartbeat are stale or missing"`,
    );
  });

  it('not_reporting row: heartbeat-only updates without a status time keep the activity start', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-17',
          stallReason: 'stale_or_missing_worker_reports',
          unchangedSince: minutesAgo(10),
          status: { state: 'unknown', updated_at: '' },
          heartbeat: { pid: 1, last_turn_at: minutesAgo(0), turn_count: 3, alive: true },
          assignedTasks: ['19'],
        }),
      ],
      [task('19', 'pending', { owner: 'worker-17' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-17',
        kind: 'not_reporting',
        reason: 'stale_or_missing_worker_reports',
        since: minutesAgo(10),
        task_ids: ['19'],
        key: 'not_reporting:worker-17:stale_or_missing_worker_reports',
      },
    ]);
  });

  it.each(['no_meaningful_turn_progress', 'no_work_start_evidence', 'missing_dependency'] as const)(
    'not_reporting row: heartbeats alone do not reset the time of a %s stall',
    (stallReason) => {
      const sinceAfterHeartbeat = (heartbeatAt: string, updatedAt: string) => deriveWorkerAttention(snapshotOf(
        [
          worker({
            name: 'worker-19',
            stallReason,
            unchangedSince: minutesAgo(10),
            status: { state: 'working', updated_at: updatedAt },
            heartbeat: { pid: 1, last_turn_at: heartbeatAt, turn_count: 3, alive: true },
            assignedTasks: ['21'],
          }),
        ],
        [task('21', 'pending', { owner: 'worker-19' })],
      ), { now: NOW }).map((entry) => entry.since);

      expect(sinceAfterHeartbeat(minutesAgo(4), minutesAgo(12))).toEqual([minutesAgo(12)]);
      expect(sinceAfterHeartbeat(minutesAgo(0), minutesAgo(12))).toEqual([minutesAgo(12)]);
      expect(sinceAfterHeartbeat(minutesAgo(0), '')).toEqual([minutesAgo(10)]);
    },
  );

  it('not_reporting row: a report time in the future is kept as written', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-6',
          stallReason: 'no_meaningful_turn_progress',
          stallDetail: 'no meaningful turn progress and pane is idle at prompt',
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(-30) },
          heartbeat: null,
          assignedTasks: ['7'],
        }),
      ],
      [task('7', 'pending', { owner: 'worker-6' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-6',
        kind: 'not_reporting',
        reason: 'no meaningful turn progress and pane is idle at prompt',
        since: minutesAgo(-30),
        task_ids: ['7'],
        key: 'not_reporting:worker-6:no_meaningful_turn_progress',
      },
    ]);
  });
});

function providerState(overrides: Partial<ProviderStateRecord>): ProviderStateRecord {
  return {
    schema_version: 1,
    provider: 'codex',
    source: 'hook',
    launch_attempt_id: 'attempt-1',
    state: 'working',
    updated_at: minutesAgo(2),
    ...overrides,
  };
}

describe('deriveWorkerAttention: provider state', () => {
  it('waiting row: a waiting worker gets an entry even without an open task', () => {
    const withReason = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'permission', updated_at: minutesAgo(3) }) })],
      [],
    );
    expect(deriveWorkerAttention(withReason, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'waiting',
        reason: 'codex is waiting for an answer (permission)',
        since: minutesAgo(3),
        task_ids: [],
        key: `waiting:worker-1:${minutesAgo(3)}`,
      },
    ]);

    const withoutReason = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', updated_at: minutesAgo(3) }) })],
      [],
    );
    expect(deriveWorkerAttention(withoutReason, { now: NOW }).map((entry) => entry.reason)).toEqual([
      'codex is waiting for an answer',
    ]);
  });

  it('provider_error row: a failed turn with an open task gets the turn text', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'usage_limit_exceeded', updated_at: minutesAgo(4) }) })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'provider_error',
        reason: 'the last codex turn failed (usage_limit_exceeded)',
        since: minutesAgo(4),
        task_ids: ['2'],
        key: `provider_error:worker-2:${minutesAgo(4)}`,
      },
    ]);
  });

  it('provider_error row: a worker_stopped state with an open task is a normal stop, while another reason still gives an entry', () => {
    const stopped = snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'worker_stopped', updated_at: minutesAgo(4) }) })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(stopped, { now: NOW })).toEqual([]);

    // Positive control: the same open task with a real failure reason is a failed turn.
    const failed = snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'usage_limit_exceeded', updated_at: minutesAgo(4) }) })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(failed, { now: NOW }).map((entry) => entry.kind)).toEqual(['provider_error']);
  });

  it('provider_error row: a worker_stopped state after the task is completed gives no entry', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'worker_stopped' }) })],
      [task('2', 'completed', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('provider_error row: a worker_stopped state of a worker stopped on purpose gives no entry', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', stoppedOnPurpose: true, assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'worker_stopped' }) })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('provider_error row: a failed turn without an open task gives no entry', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-2', assignedTasks: ['2'], providerState: providerState({ state: 'failed', reason: 'usage_limit_exceeded' }) })],
      [task('2', 'completed', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('provider_error row: a failed turn on a busy pane is not reported, because the worker works again', () => {
    const failed = providerState({ state: 'failed', reason: 'usage_limit_exceeded', updated_at: minutesAgo(4) });
    const working = snapshotOf(
      [worker({ name: 'worker-2', paneState: 'busy', assignedTasks: ['2'], providerState: failed })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(working, { now: NOW })).toEqual([]);

    // Positive control: the same failed turn on an idle pane is still a provider error.
    const idle = snapshotOf(
      [worker({ name: 'worker-2', paneState: 'idle', assignedTasks: ['2'], providerState: failed })],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(idle, { now: NOW }).map((entry) => entry.kind)).toEqual(['provider_error']);
  });

  it('one entry when the recorded provider error and a failed state both exist: the recorded error wins', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-2',
          assignedTasks: ['2'],
          providerFailure: { error: 'usage_limit_exceeded', at: minutesAgo(4), launch_attempt_id: 'attempt-1' },
          providerState: providerState({ state: 'failed', reason: 'usage_limit_exceeded', updated_at: minutesAgo(4) }),
        }),
      ],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'provider_error',
        reason: 'the provider returned usage_limit_exceeded',
        since: minutesAgo(4),
        task_ids: ['2'],
        key: `provider_error:worker-2:usage_limit_exceeded:${minutesAgo(4)}`,
      },
    ]);
  });

  it.each([
    ['a reset time', { resetsAt: '2026-12-30T22:00:00.000Z' }, 'the provider returned rate_limit; resets at 2026-12-30T22:00:00.000Z'],
    ['an unknown reset time', { resetsAt: null }, 'the provider returned rate_limit; reset time unknown'],
    ['no reset field', {}, 'the provider returned rate_limit'],
  ])('provider_error row names %s in the reason, with the same key', (_label, extra, reason) => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-2',
          assignedTasks: ['2'],
          providerFailure: { error: 'rate_limit', at: minutesAgo(4), launch_attempt_id: null, ...extra },
        }),
      ],
      [task('2', 'in_progress', { owner: 'worker-2' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-2',
        kind: 'provider_error',
        reason,
        since: minutesAgo(4),
        task_ids: ['2'],
        key: `provider_error:worker-2:rate_limit:${minutesAgo(4)}`,
      },
    ]);
  });

  it('waiting is checked before blocked: a blocked worker that is also waiting gets the waiting entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-1',
          status: { state: 'blocked', reason: 'needs an answer', updated_at: minutesAgo(10) },
          assignedTasks: ['1'],
          providerState: providerState({ state: 'waiting', reason: 'permission', updated_at: minutesAgo(3) }),
        }),
      ],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['waiting']);
  });

  it('waiting row: a choice dialog keeps one key per turn, though its record is rewritten', () => {
    const first = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'choice_dialog', turn_id: 'turn-7', updated_at: minutesAgo(3) }) })],
      [],
    );
    const later = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'choice_dialog', turn_id: 'turn-7', updated_at: minutesAgo(1) }) })],
      [],
    );
    expect(deriveWorkerAttention(first, { now: NOW }).map((entry) => entry.key)).toEqual(['waiting:worker-1:turn-7']);
    expect(deriveWorkerAttention(later, { now: NOW }).map((entry) => entry.key)).toEqual(['waiting:worker-1:turn-7']);
  });

  it('waiting row: a second question in the same turn gets its own key', () => {
    const question = (updatedMinutes: number) =>
      snapshotOf(
        [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'permission', turn_id: 'turn-7', updated_at: minutesAgo(updatedMinutes) }) })],
        [],
      );
    expect(deriveWorkerAttention(question(3), { now: NOW }).map((entry) => entry.key)).toEqual([`waiting:worker-1:${minutesAgo(3)}`]);
    expect(deriveWorkerAttention(question(2), { now: NOW }).map((entry) => entry.key)).toEqual([`waiting:worker-1:${minutesAgo(2)}`]);
  });

  it('waiting row: a waiting record older than the threshold stays when silenceMs is 0', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'permission', updated_at: minutesAgo(31) }) })],
      [],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW, silenceMs: 0 }).map((entry) => entry.kind)).toEqual(['waiting']);
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual([]);
  });

  it('waiting row: a choice dialog never ages out', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', providerState: providerState({ state: 'waiting', reason: 'choice_dialog', updated_at: minutesAgo(90) }) })],
      [],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['waiting']);
  });

  it('waiting row: a choice dialog the screen no longer shows gives no entry, even without a final entry', () => {
    const record = providerState({ state: 'waiting', reason: 'choice_dialog', turn_id: 'turn-9', updated_at: minutesAgo(600) });
    const closed = reconcileWithPane(record, { busy: false, idle: true, choiceOpen: false }, NOW);
    const snapshot = snapshotOf([worker({ name: 'worker-1', providerState: closed ?? undefined })], []);
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('waiting row: a choice dialog still on screen keeps its entry however old its record is', () => {
    const record = providerState({ state: 'waiting', reason: 'choice_dialog', turn_id: 'turn-9', updated_at: minutesAgo(600) });
    const open = reconcileWithPane(record, { busy: false, idle: true, choiceOpen: true }, NOW);
    const snapshot = snapshotOf([worker({ name: 'worker-1', providerState: open ?? undefined })], []);
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      expect.objectContaining({ kind: 'waiting', key: 'waiting:worker-1:turn-9' }),
    ]);
  });

  it('waiting row: a waiting record older than 30 minutes no longer hides the worker other attention', () => {
    const stale = (waitingMinutes: number) =>
      snapshotOf(
        [
          worker({
            name: 'worker-1',
            status: { state: 'blocked', reason: 'needs an API decision', updated_at: minutesAgo(40) },
            assignedTasks: ['1'],
            providerState: providerState({ state: 'waiting', reason: 'permission', updated_at: minutesAgo(waitingMinutes) }),
          }),
        ],
        [task('1', 'in_progress', { owner: 'worker-1' })],
      );

    expect(deriveWorkerAttention(stale(31), { now: NOW }).map((entry) => entry.kind)).toEqual(['blocked']);
    expect(deriveWorkerAttention(stale(29), { now: NOW }).map((entry) => entry.kind)).toEqual(['waiting']);
  });

  it('a working provider state with a still screen is silent, not not_reporting', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-4', unchangedSince: minutesAgo(31), providerState: providerState({ state: 'working' }), assignedTasks: ['5'] })],
      [task('5', 'in_progress', { owner: 'worker-4' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-4',
        kind: 'silent',
        reason: 'no change on screen for 31m',
        since: minutesAgo(31),
        task_ids: ['5'],
        key: 'silent:worker-4',
      },
    ]);
  });
});

describe('deriveWorkerAttention: remote link', () => {
  type RemoteLink = NonNullable<SnapshotWorker['remoteLink']>;
  const link = (state: RemoteLink['state'], since: string): RemoteLink => ({
    host: 'build',
    state,
    since,
    launch_attempt_id: 'attempt-1',
    fetched_head: null,
    last_error: null,
  });

  it('gives no entry for a reconnecting link before it has been down for ten minutes', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], remoteLink: link('reconnecting', minutesAgo(9)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('gives one remote_disconnected entry once the link has been down for ten minutes', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], remoteLink: link('reconnecting', minutesAgo(10)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'remote_disconnected',
        reason: 'the remote link to build has been down for 10m',
        since: minutesAgo(10),
        task_ids: ['1'],
        key: 'remote_disconnected:worker-1',
      },
    ]);
  });

  it('gives no silent entry for a reconnecting link with a screen still for forty minutes', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(40), remoteLink: link('reconnecting', minutesAgo(5)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('gives no not_reporting entry for a reconnecting link, even with a stall reason', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-1',
          assignedTasks: ['1'],
          unchangedSince: minutesAgo(40),
          stallReason: 'no_work_start_evidence',
          remoteLink: link('reconnecting', minutesAgo(5)),
        }),
      ],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a dead worker with a reconnecting link gives the dead entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-1',
          liveness: 'dead',
          providerLiveness: 'dead',
          assignedTasks: ['1'],
          remoteLink: link('reconnecting', minutesAgo(20)),
        }),
      ],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['dead']);
  });

  it('gives one remote_work_held entry for a connected link with a held error, and its reason is that error', () => {
    const error = 'The leader\'s copy of the worker does not have omc-remote/w1 checked out';
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(5), remoteLink: { ...link('connected', minutesAgo(5)), held: error } })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'remote_work_held',
        reason: error,
        since: minutesAgo(5),
        task_ids: ['1'],
        key: `remote_work_held:worker-1:${error}`,
      },
    ]);
  });

  it('gives one remote_work_held entry for an ended link with a held error and an open task', () => {
    const error = 'The leader\'s copy of the worker does not have omc-remote/w1 checked out';
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(5), remoteLink: { ...link('ended', minutesAgo(5)), held: error } })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'remote_work_held',
        reason: error,
        since: minutesAgo(5),
        task_ids: ['1'],
        key: `remote_work_held:worker-1:${error}`,
      },
    ]);
  });

  it('gives no remote_work_held entry for an ended link with a held error and no open task', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(5), remoteLink: { ...link('ended', minutesAgo(5)), held: 'held' } })],
      [task('1', 'completed', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('a dead worker with an ended link and a held error gives the dead entry', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-1',
          liveness: 'dead',
          providerLiveness: 'dead',
          assignedTasks: ['1'],
          unchangedSince: minutesAgo(5),
          remoteLink: { ...link('ended', minutesAgo(5)), held: 'held' },
        }),
      ],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['dead']);
  });

  it('gives no remote_work_held entry once the held error is cleared', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(5), remoteLink: link('connected', minutesAgo(5)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });

  it('gives no remote_work_held entry for a host error on a connected link, and the silence check still runs', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], unchangedSince: minutesAgo(40), remoteLink: { ...link('connected', minutesAgo(40)), last_error: 'the nudge did not reach the agent session' } })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['silent']);
  });

  it('a reconnecting link with a last error gives remote_disconnected, not remote_work_held', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-1', assignedTasks: ['1'], remoteLink: { ...link('reconnecting', minutesAgo(10)), last_error: 'ssh exited 255' } })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(snapshot, { now: NOW }).map((entry) => entry.kind)).toEqual(['remote_disconnected']);
  });

  it('the silence clock starts when a connected link came back, not at the last screen change', () => {
    const fresh = snapshotOf(
      [worker({ name: 'worker-1', unchangedSince: minutesAgo(40), assignedTasks: ['1'], remoteLink: link('connected', minutesAgo(5)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(fresh, { now: NOW })).toEqual([]);

    const long = snapshotOf(
      [worker({ name: 'worker-1', unchangedSince: minutesAgo(40), assignedTasks: ['1'], remoteLink: link('connected', minutesAgo(31)) })],
      [task('1', 'in_progress', { owner: 'worker-1' })],
    );
    expect(deriveWorkerAttention(long, { now: NOW })).toEqual([
      {
        worker: 'worker-1',
        kind: 'silent',
        reason: 'no change on screen for 31m',
        since: minutesAgo(31),
        task_ids: ['1'],
        key: 'silent:worker-1',
      },
    ]);
  });

  // Fails on the previous code: a stall reason that is an array reached the reason, and formatWorkerAttention threw on it.
  it('a stall reason that is not text gives the fixed reason text, and the line still formats', () => {
    const snapshot = snapshotOf(
      [
        worker({
          name: 'worker-11',
          stallReason: ['no_work_start_evidence'] as unknown as SnapshotWorker['stallReason'],
          unchangedSince: minutesAgo(10),
          status: { state: 'working', updated_at: minutesAgo(12) },
          assignedTasks: ['12'],
        }),
      ],
      [task('12', 'pending', { owner: 'worker-11' })],
    );
    const entries = deriveWorkerAttention(snapshot, { now: NOW, stallGraceMs: 0 });
    expect(entries).toEqual([
      {
        worker: 'worker-11',
        kind: 'not_reporting',
        reason: 'the worker stopped reporting without a reason',
        since: minutesAgo(12),
        task_ids: ['12'],
        key: 'not_reporting:worker-11:unknown',
      },
    ]);
    expect(formatWorkerAttention(entries[0], NOW)).toBe(
      `attention worker=worker-11 kind=not_reporting tasks=1 since=${minutesAgo(12)} for=12m reason="the worker stopped reporting without a reason"`,
    );
  });

  // Fails on the previous code: the dead and blocked keys named no launch and no report, so a new launch had the same key.
  it('a new launch of a worker with the same tasks gets new dead and blocked keys', () => {
    const deadKeys = (attempt: string): string[] =>
      deriveWorkerAttention(
        snapshotOf(
          [
            worker({
              name: 'worker-1',
              liveness: 'dead',
              providerLiveness: 'dead',
              assignedTasks: ['1'],
              status: { state: 'working', updated_at: minutesAgo(20), launch_attempt_id: attempt },
            }),
          ],
          [task('1', 'in_progress', { owner: 'worker-1' })],
        ),
        { now: NOW },
      ).map((entry) => entry.key);
    expect(deadKeys('attempt-1')).toEqual(['dead:worker-1:attempt-1:1']);
    expect(deadKeys('attempt-2')).toEqual(['dead:worker-1:attempt-2:1']);

    const blockedKeys = (updatedAt: string): string[] =>
      deriveWorkerAttention(
        snapshotOf(
          [worker({ name: 'worker-2', status: { state: 'blocked', reason: 'needs API decision', updated_at: updatedAt }, assignedTasks: ['2'] })],
          [task('2', 'blocked', { owner: 'worker-2' })],
        ),
        { now: NOW },
      ).map((entry) => entry.key);
    expect(blockedKeys(minutesAgo(20))).toEqual([`blocked:worker-2:needs API decision:${minutesAgo(20)}`]);
    expect(blockedKeys(minutesAgo(5))).not.toEqual(blockedKeys(minutesAgo(20)));
  });

  // Fails on the previous code: the kind did not exist, so a worker whose screen stayed unreadable never ended a wait.
  it('an unreadable screen gives unreadable_screen once the wait has seen it unreadable for the silence threshold', () => {
    const snapshot = snapshotOf(
      [worker({ name: 'worker-7', paneState: undefined, assignedTasks: ['8'] })],
      [task('8', 'in_progress', { owner: 'worker-7' })],
    );
    const unreadableFor = (minutes: number) => new Map([['worker-7', NOW - minutes * MINUTE_MS]]);

    expect(deriveWorkerAttention(snapshot, { now: NOW, unreadableSince: unreadableFor(29) })).toEqual([]);
    expect(deriveWorkerAttention(snapshot, { now: NOW, unreadableSince: unreadableFor(30) })).toEqual([
      {
        worker: 'worker-7',
        kind: 'unreadable_screen',
        reason: 'the screen has not been readable for 30m',
        since: minutesAgo(30),
        task_ids: ['8'],
        key: 'unreadable_screen:worker-7',
      },
    ]);
    expect(deriveWorkerAttention(snapshot, { now: NOW, silenceMs: 0, unreadableSince: unreadableFor(60) })).toEqual([]);
    expect(deriveWorkerAttention(snapshot, { now: NOW })).toEqual([]);
  });
});

describe('isWorkerDead', () => {
  it('needs provider death, or pane death without a provider that is still alive', () => {
    expect(isWorkerDead(worker({ name: 'w', liveness: 'dead', providerLiveness: 'alive' }))).toBe(false);
    expect(isWorkerDead(worker({ name: 'w', liveness: 'dead', providerLiveness: 'unknown' }))).toBe(true);
    expect(isWorkerDead(worker({ name: 'w', liveness: 'alive', providerLiveness: 'dead' }))).toBe(true);
  });

  it('a worker stopped on purpose is not dead, whatever its provider reports', () => {
    expect(isWorkerDead(worker({ name: 'w', providerLiveness: 'dead', stoppedOnPurpose: true }))).toBe(false);
    expect(isWorkerDead(worker({ name: 'w', liveness: 'dead', providerLiveness: 'unknown', stoppedOnPurpose: true }))).toBe(false);
  });
});

describe('workableTaskIds', () => {
  it('lists in_progress tasks, and pending tasks only once every dependency is completed', () => {
    const tasks = snapshotOf(
      [],
      [
        task('1', 'in_progress', { owner: 'w' }),
        task('2', 'pending', { owner: 'w', depends_on: ['1'] }),
        task('3', 'pending', { owner: 'w', depends_on: ['missing'] }),
        task('4', 'pending', { owner: 'other' }),
      ],
    ).tasks;
    expect(workableTaskIds(worker({ name: 'w', assignedTasks: ['1', '2', '3'] }), tasks)).toEqual(['1']);
  });
});

describe('formatWorkerAttention', () => {
  it('writes one line with the since time and how long it has lasted', () => {
    const entry: WorkerAttention = {
      worker: 'worker-2',
      kind: 'silent',
      reason: 'no change on screen for 34m',
      since: minutesAgo(34),
      task_ids: ['1', '2'],
      key: 'silent:worker-2',
    };
    expect(formatWorkerAttention(entry, NOW)).toBe(
      `attention worker=worker-2 kind=silent tasks=2 since=${minutesAgo(34)} for=34m reason="no change on screen for 34m"`,
    );
  });

  it('writes since=unknown and no duration when the time is missing', () => {
    const entry: WorkerAttention = { worker: 'w', kind: 'dead', reason: 'gone', since: null, task_ids: ['1'], key: 'dead:w:1' };
    expect(formatWorkerAttention(entry, NOW)).toBe('attention worker=w kind=dead tasks=1 since=unknown reason="gone"');
  });

  it('writes since=unknown and no duration when the time is after now', () => {
    const entry: WorkerAttention = { worker: 'w', kind: 'not_reporting', reason: 'stalled', since: minutesAgo(-30), task_ids: ['1'], key: 'k' };
    expect(formatWorkerAttention(entry, NOW)).toBe('attention worker=w kind=not_reporting tasks=1 since=unknown reason="stalled"');
  });

  it('turns whitespace into spaces, double quotes into apostrophes, and cuts the reason at 300 characters', () => {
    const multiline: WorkerAttention = { worker: 'w', kind: 'blocked', reason: 'line one\nsay "hi"', since: null, task_ids: [], key: 'k' };
    expect(formatWorkerAttention(multiline, NOW)).toContain(`reason="line one say 'hi'"`);

    const long: WorkerAttention = { worker: 'w', kind: 'blocked', reason: 'x'.repeat(400), since: null, task_ids: [], key: 'k' };
    expect(formatWorkerAttention(long, NOW).endsWith(`reason="${'x'.repeat(300)}"`)).toBe(true);
  });

  it('strips terminal escape sequences and C0/C1 control bytes from the reason', () => {
    const entry: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: '\x1b]0;title\x07needs \x1b[31mAPI\x1b[0m \u009b1mdecision\u009b0m\x07\x85',
      since: null,
      task_ids: [],
      key: 'k',
    };
    const line = formatWorkerAttention(entry, NOW);
    expect(line).toBe('attention worker=w kind=blocked tasks=0 since=unknown reason="needs API decision"');
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it('strips a reason with many unterminated OSC openers in linear time', () => {
    const entry: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: `${'\x1b]'.repeat(20_000)}needs API decision`,
      since: null,
      task_ids: [],
      key: 'k',
    };
    const started = Date.now();
    const line = formatWorkerAttention(entry, NOW);
    expect(line).toBe('attention worker=w kind=blocked tasks=0 since=unknown reason="needs API decision"');
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('strips terminal escape sequences and newlines from the since time', () => {
    const escaped: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: 'waiting',
      since: `\x1b]0;title\x07\x1b[31m${minutesAgo(10)}\x1b[0m`,
      task_ids: ['1'],
      key: 'k',
    };
    const escapedLine = formatWorkerAttention(escaped, NOW);
    expect(escapedLine).toBe(`attention worker=w kind=blocked tasks=1 since=${minutesAgo(10)} for=10m reason="waiting"`);
    expect(escapedLine).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const injected: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: 'waiting',
      since: `${minutesAgo(10)}\nreason="forged"`,
      task_ids: ['1'],
      key: 'k',
    };
    const injectedLine = formatWorkerAttention(injected, NOW);
    expect(injectedLine).toBe('attention worker=w kind=blocked tasks=1 since=unknown reason="waiting"');
    expect(injectedLine).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);

    const comment = `${new Date(NOW).toUTCString()} (reason="forged")`;
    expect(formatWorkerAttention({ ...injected, since: comment }, NOW)).not.toContain('forged');
  });

  it.each([
    ['ESC ]', '\x1b]', 'BEL', '\x07'],
    ['ESC ]', '\x1b]', 'U+009C', '\u009c'],
    ['ESC ]', '\x1b]', 'ESC \\', '\x1b\\'],
    ['U+009D', '\u009d', 'BEL', '\x07'],
    ['U+009D', '\u009d', 'U+009C', '\u009c'],
    ['U+009D', '\u009d', 'ESC \\', '\x1b\\'],
  ])('strips an OSC sequence opened by %s and ended by %s from the reason', (_opener, open, _end, end) => {
    const entry: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: `before ${open}0;hidden title${end}after`,
      since: null,
      task_ids: [],
      key: 'k',
    };
    const line = formatWorkerAttention(entry, NOW);
    expect(line).toBe('attention worker=w kind=blocked tasks=0 since=unknown reason="before after"');
    expect(line).not.toContain('hidden title');
    expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });

  it.each([
    ['a number', 123],
    ['null', null],
  ])('names a reason that is %s as unknown instead of throwing', (_label, reason) => {
    const entry = { worker: 'w', kind: 'blocked', reason, since: null, task_ids: [], key: 'k' } as unknown as WorkerAttention;
    expect(formatWorkerAttention(entry, NOW)).toBe('attention worker=w kind=blocked tasks=0 since=unknown reason="unknown"');
  });

  it('keeps the text after an unterminated U+009D opener visible', () => {
    const entry: WorkerAttention = {
      worker: 'w',
      kind: 'blocked',
      reason: '\u009dneeds API decision',
      since: null,
      task_ids: [],
      key: 'k',
    };
    expect(formatWorkerAttention(entry, NOW)).toBe(
      'attention worker=w kind=blocked tasks=0 since=unknown reason="needs API decision"',
    );
  });
});
