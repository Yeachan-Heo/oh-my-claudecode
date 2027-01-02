import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sleepStopsWorkers, type TeamSnapshotV2 } from '../runtime-v2.js';
import type { ProviderStateRecord } from '../provider-state.js';
import type { OpenLeaderQuestion } from '../mailbox-unread.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { reserveTeamInstance } from '../team-instance.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import {
  isTeamWaitRunning,
  TEAM_WAIT_POLL_MS,
  TEAM_WAIT_REMIND_MS,
  waitForTeam,
  type TeamWaitResult,
} from '../team-wait.js';
import type { TeamConfig, TeamSleepState, TeamTask } from '../types.js';

// A failed write stands in for a busy lifecycle lock: the write returns false and the wait goes on.
const writeFaults = vi.hoisted(() => ({ failNext: 0 }));

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteJson: async (...args: Parameters<typeof actual.atomicWriteJson>) => {
      if (writeFaults.failNext > 0) {
        writeFaults.failNext -= 1;
        throw new Error('lifecycle lock busy');
      }
      return actual.atomicWriteJson(...args);
    },
  };
});

// Runs once before the next lifecycle lock of a wait write, so a test can change the wait file between its read and its write.
const lockHooks = vi.hoisted(() => ({ beforeLock: undefined as (() => void) | undefined }));

vi.mock('../team-instance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-instance.js')>();
  return {
    ...actual,
    withTeamInstanceLifecycleLock: <T>(cwd: string, teamName: string, fn: () => Promise<T> | T): Promise<T> => {
      const hook = lockHooks.beforeLock;
      lockHooks.beforeLock = undefined;
      hook?.();
      return actual.withTeamInstanceLifecycleLock(cwd, teamName, fn);
    },
  };
});

const redriveMocks = vi.hoisted(() => ({
  redriveMailboxNotifications: vi.fn(async () => ({ attempted: 0, notified: 0 })),
}));

vi.mock('../mailbox-redrive.js', () => ({
  redriveMailboxNotifications: redriveMocks.redriveMailboxNotifications,
}));

const TEAM = 'demo';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 31, 8, 0, 0);

type SnapshotWorker = TeamSnapshotV2['workers'][number];

const iso = (ms: number): string => new Date(ms).toISOString();

function question(worker: string, messageId: string, body = 'Which branch should I use?'): OpenLeaderQuestion {
  return { messageId, fromWorker: worker, body, createdAt: iso(T0) };
}

function worker(name: string, extra: Partial<SnapshotWorker> = {}): SnapshotWorker {
  return {
    name,
    alive: true,
    liveness: 'alive',
    providerLiveness: 'alive',
    status: { state: 'working', updated_at: iso(T0) },
    heartbeat: null,
    assignedTasks: [],
    turnsWithoutProgress: 0,
    paneState: 'busy',
    unchangedSince: iso(T0),
    ...extra,
  };
}

function dead(name: string, extra: Partial<SnapshotWorker> = {}): SnapshotWorker {
  return worker(name, { alive: false, liveness: 'dead', providerLiveness: 'dead', paneState: undefined, ...extra });
}

function task(id: string, status: TeamTask['status'], owner?: string): TeamTask {
  return { id, subject: `task ${id}`, description: '', status, owner, created_at: iso(T0) };
}

function snapshotOf(workers: SnapshotWorker[], items: TeamTask[]): TeamSnapshotV2 {
  const count = (status: TeamTask['status']): number => items.filter((item) => item.status === status).length;
  return {
    teamName: TEAM,
    phase: 'executing',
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
    allTasksTerminal: items.every((item) => item.status === 'completed' || item.status === 'failed'),
    deadWorkers: [],
    nonReportingWorkers: [],
    recommendations: [],
    performance: { list_tasks_ms: 0, worker_scan_ms: 0, total_ms: 0, updated_at: iso(T0) },
  };
}

function config(names: string[], extra: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: INSTANCE,
    workers: names.map((name) => ({ name })),
    ...extra,
  } as unknown as TeamConfig;
}

type ConfigWorker = TeamConfig['workers'][number];

const REMOTE = { host: 'build', workspace: '/srv/app', worker_id: 'remote-worker' };

/** The team's own tmux server: its socket has a space, so the close command must quote it. */
const IDENTITY = { socket_path: '/tmp/omc wait/o-demo.sock', server_pid: 4242, process_started_at: iso(T0) };

/** A worker row of the config; a remote row names its host, and its pane_id is the panel on the leader's multiplexer. */
function configWorker(name: string, extra: Record<string, unknown> = {}): ConfigWorker {
  return { name, ...extra } as unknown as ConfigWorker;
}

interface RunInput {
  snapshot: (at: number) => TeamSnapshotV2 | Error;
  workers?: string[];
  config?: (at: number) => TeamConfig | null;
  questions?: (at: number) => OpenLeaderQuestion[];
  start?: number;
  timeoutMinutes?: number;
  silenceMinutes?: number;
  onSleep?: (at: number) => void;
}

/** Runs one wait on a fake clock: every sleep advances the clock by one poll interval. */
async function runWait(cwd: string, input: RunInput): Promise<TeamWaitResult> {
  let clock = input.start ?? T0;
  const names = input.workers ?? ['worker-1', 'worker-2'];
  return waitForTeam(TEAM, cwd, {
    timeoutMs: input.timeoutMinutes === undefined ? undefined : input.timeoutMinutes * MINUTE,
    silenceMs: input.silenceMinutes === undefined ? undefined : input.silenceMinutes * MINUTE,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      input.onSleep?.(clock);
    },
    monitor: async () => {
      const value = input.snapshot(clock);
      if (value instanceof Error) throw value;
      return value;
    },
    readConfig: async () => (input.config ? input.config(clock) : config(names)),
    readQuestions: async () => (input.questions ? input.questions(clock) : []),
  });
}

function waitedMs(result: TeamWaitResult): number {
  return result.ok ? result.waited_ms : Number.NaN;
}

// Outside a git repository the team state and the instance registry live under HOME/.omc, so each test gets its own HOME.
function isolateFixtureRoot(root: string): () => void {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;

  return () => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousOmcStateDir;
  };
}

let cwd = '';
let root = '';
let restoreFixtureEnv: (() => void) | undefined;

beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), 'team-wait-'));
  restoreFixtureEnv = isolateFixtureRoot(cwd);
  root = absPath(cwd, TeamPaths.root(TEAM));
  await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: INSTANCE });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify({ name: TEAM, instance_id: INSTANCE }));
});

afterEach(() => {
  restoreFixtureEnv?.();
  restoreFixtureEnv = undefined;
  rmSync(cwd, { recursive: true, force: true });
});

function seedWaitState(state: Record<string, unknown>): void {
  writeFileSync(absPath(cwd, TeamPaths.waitState(TEAM)), JSON.stringify({ schema_version: 1, reported: {}, ...state }));
}

function readWaitStateFile(): { reported: Record<string, string>; waiter?: unknown } {
  return JSON.parse(readFileSync(absPath(cwd, TeamPaths.waitState(TEAM)), 'utf8'));
}

describe('team wait: dead workers', () => {
  it('ends with worker_dead once a dead worker with an open task is seen in two rounds', async () => {
    const items = [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')];
    const busy = snapshotOf([worker('worker-1'), worker('worker-2')], items);
    const gone = snapshotOf([worker('worker-1'), dead('worker-2')], items);

    const result = await runWait(cwd, { snapshot: (at) => (at === T0 ? busy : gone) });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_dead',
      waited_ms: 2 * TEAM_WAIT_POLL_MS,
      workers: [{ worker: 'worker-2', kind: 'dead', task_ids: ['2'], new: true }],
    });
  });

  it('does not end on a dead worker whose task is completed in the next round', async () => {
    const first = snapshotOf([worker('worker-1'), dead('worker-2')], [
      task('2', 'in_progress', 'worker-2'),
      task('3', 'in_progress', 'worker-1'),
    ]);
    const later = snapshotOf([worker('worker-1'), dead('worker-2')], [
      task('2', 'completed', 'worker-2'),
      task('3', 'in_progress', 'worker-1'),
    ]);

    const result = await runWait(cwd, { snapshot: (at) => (at === T0 ? first : later), timeoutMinutes: 1 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('does not repeat worker_dead for a reported dead worker before two hours have passed', async () => {
    // worker-1 keeps a task of its own, so it is not free; silence is off so only worker_dead can end the wait.
    const gone = snapshotOf(
      [worker('worker-1'), dead('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );
    const first = await runWait(cwd, { snapshot: () => gone });
    expect(first).toMatchObject({ ok: true, reason: 'worker_dead' });

    const second = await runWait(cwd, { snapshot: () => gone, silenceMinutes: 0 });

    expect(second).toMatchObject({ ok: true, reason: 'worker_dead', workers: [{ worker: 'worker-2', new: true }] });
    expect(waitedMs(second)).toBeGreaterThanOrEqual(TEAM_WAIT_REMIND_MS);
  });

  it('ends the second wait with worker_dead in its second round when every worker is dead', async () => {
    const allGone = snapshotOf(
      [dead('worker-1'), dead('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'pending', 'worker-2')],
    );
    const first = await runWait(cwd, { snapshot: () => allGone });
    expect(first).toMatchObject({ ok: true, reason: 'worker_dead', waited_ms: TEAM_WAIT_POLL_MS });

    const second = await runWait(cwd, { snapshot: () => allGone });

    expect(second).toMatchObject({ ok: true, reason: 'worker_dead', waited_ms: TEAM_WAIT_POLL_MS });
  });

  it('ends all_tasks_finished for a dead worker when every task is terminal', async () => {
    const result = await runWait(cwd, {
      workers: ['worker-1'],
      snapshot: () => snapshotOf([dead('worker-1')], [task('1', 'completed', 'worker-1')]),
    });

    expect(result).toMatchObject({ ok: true, reason: 'all_tasks_finished', tasks: { completed: 1 }, workers: [] });
  });
});

describe('team wait: tasks blocked after failures', () => {
  // A failed task that reached the default limit of 3 and is not handed out again.
  function blockedTask(id: string, owner = 'worker-1'): TeamTask {
    const failures = [1, 2, 3].map((n) => ({ at: iso(T0), worker: owner, reason: `attempt ${n} failed`, source: 'worker' as const }));
    return { ...task(id, 'failed', owner), failure_record: { count: 3, total: 3, failures, retries: [] } };
  }

  it('ends all_tasks_finished with the override next when the blocked task is the last one terminal', async () => {
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1')], [task('1', 'completed', 'worker-1'), blockedTask('2')]),
      workers: ['worker-1'],
    });

    expect(result).toMatchObject({ ok: true, reason: 'all_tasks_finished' });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toContain('Task 2 reached the failure limit');
    expect(result.next).toContain('--override');
    expect(result.next).toContain('Shut down only after that decision');
    expect(result.next).not.toContain('team shutdown');
  });

  it('uses the plural in all_tasks_finished when several blocked tasks are the last ones terminal', async () => {
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1')], [task('1', 'completed', 'worker-1'), blockedTask('2'), blockedTask('3')]),
      workers: ['worker-1'],
    });

    expect(result).toMatchObject({ ok: true, reason: 'all_tasks_finished' });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toContain('Tasks 2, 3 reached the failure limit');
    expect(result.next).toContain('retry them with --override or drop them');
    expect(result.next).not.toContain('team shutdown');
  });

  it('ends task_blocked_after_failures while another task is still in progress', async () => {
    const items = [blockedTask('1'), task('2', 'in_progress', 'worker-2')];
    const result = await runWait(cwd, { snapshot: () => snapshotOf([worker('worker-1'), worker('worker-2')], items) });

    expect(result).toMatchObject({ ok: true, reason: 'task_blocked_after_failures', waited_ms: 0 });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toContain('Decide on task 1: ');
    expect(result.next).toContain('--override or drop it');
  });

  it('uses the plural in task_blocked_after_failures when several tasks are blocked', async () => {
    const items = [blockedTask('1'), blockedTask('2'), task('3', 'in_progress', 'worker-2')];
    const result = await runWait(cwd, { snapshot: () => snapshotOf([worker('worker-1'), worker('worker-2')], items) });

    expect(result).toMatchObject({ ok: true, reason: 'task_blocked_after_failures' });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toContain('Decide on tasks 1, 2: ');
    expect(result.next).toContain('retry them with --override or drop them');
  });

  it('does not end again with task_blocked_after_failures for the same blocked task', async () => {
    const items = [blockedTask('1'), task('2', 'in_progress', 'worker-2')];
    const busy = snapshotOf([worker('worker-1'), worker('worker-2')], items);

    const first = await runWait(cwd, { snapshot: () => busy, timeoutMinutes: 1 });
    expect(first).toMatchObject({ ok: true, reason: 'task_blocked_after_failures' });

    const second = await runWait(cwd, { snapshot: () => busy, timeoutMinutes: 1 });
    expect(second).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('does not block a wait when the failure limit is 0', async () => {
    const items = [blockedTask('1'), task('2', 'in_progress', 'worker-2')];
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1'), worker('worker-2')], items),
      config: () => config(['worker-1', 'worker-2'], { task_failure_limit: 0 }),
      timeoutMinutes: 1,
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });
});

describe('team wait: provider errors', () => {
  const providerError = (error: string): NonNullable<SnapshotWorker['providerFailure']> => ({
    error,
    at: iso(T0),
    launch_attempt_id: null,
  });

  it('ends with worker_provider_error for a worker with an open task and a recorded provider error', async () => {
    // The provider error stopped the worker, so its pane is idle; the wait must not read that as a free worker first.
    const snap = snapshotOf(
      [worker('worker-1', { paneState: 'idle', providerFailure: providerError('rate_limit') })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'] });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_provider_error',
      waited_ms: 0,
      workers: [
        {
          worker: 'worker-1',
          kind: 'provider_error',
          reason: 'the provider returned rate_limit',
          task_ids: ['1'],
          new: true,
        },
      ],
    });
  });

  it('does not report team_idle while a reported provider-error worker still has an open task', async () => {
    seedWaitState({ reported: { [`provider_error:worker-1:rate_limit:${iso(T0)}`]: iso(T0) } });
    const snap = snapshotOf(
      [worker('worker-1', { paneState: 'idle', providerFailure: providerError('rate_limit') }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1'), task('2', 'completed', 'worker-2')],
    );

    const result = await runWait(cwd, { snapshot: () => snap, timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', workers: [{ worker: 'worker-1', new: false }] });
  });
});

describe('team wait: idle teams and blocked workers', () => {
  const idleAfterThreeMinutes = 3 * MINUTE;

  it('reports team_idle for a reported dead worker and a free partner after three minutes', async () => {
    seedWaitState({ reported: { 'dead:worker-1:1': iso(T0) } });
    const items = [task('1', 'in_progress', 'worker-1'), task('2', 'completed', 'worker-2')];
    const idle = snapshotOf([dead('worker-1'), worker('worker-2', { paneState: 'idle' })], items);

    const first = await runWait(cwd, { snapshot: () => idle });

    expect(first).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: idleAfterThreeMinutes });
    expect(readWaitStateFile().reported).toHaveProperty('team_idle:1');

    const second = await runWait(cwd, { snapshot: () => idle, timeoutMinutes: 10 });
    expect(second).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('reports team_idle after three minutes when two working workers sit at an empty prompt', async () => {
    const items = [task('1', 'pending')];
    const snap = snapshotOf(
      [worker('worker-1', { status: { state: 'working', updated_at: iso(T0) }, paneState: 'idle' }),
        worker('worker-2', { status: { state: 'working', updated_at: iso(T0) }, paneState: 'idle' })],
      items,
    );

    const result = await runWait(cwd, { snapshot: () => snap });

    expect(result).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: idleAfterThreeMinutes });
  });

  it('keeps a reported blocked worker with a busy pane out of team_idle', async () => {
    seedWaitState({ reported: { 'blocked:worker-1:needs an answer': iso(T0) } });
    const blocked = worker('worker-1', {
      status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) },
      paneState: 'busy',
    });
    const snap = snapshotOf([blocked], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('counts a reported blocked worker with an idle pane as free, so team_idle ends the wait', async () => {
    seedWaitState({ reported: { 'blocked:worker-1:needs an answer': iso(T0) } });
    const blocked = worker('worker-1', {
      status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) },
      paneState: 'idle',
    });
    const snap = snapshotOf([blocked, worker('worker-2', { paneState: 'idle' })], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, { snapshot: () => snap });

    expect(result).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: idleAfterThreeMinutes });
  });

  it('does not end a lone worker with an unknown pane and no tasks before its screen has been still for 30 minutes', async () => {
    const unknownPane = worker('worker-1', { paneState: 'unknown' });
    const snap = snapshotOf([unknownPane], [task('1', 'pending')]);

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('reports team_idle 33 minutes after the last screen change for a lone worker with an unknown pane', async () => {
    const snap = snapshotOf([worker('worker-1', { paneState: 'unknown' })], [task('1', 'pending')]);

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'] });

    expect(result).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: 33 * MINUTE });
  });

  it('does not treat a worker with unknown liveness and no screen history as free', async () => {
    const unknown = worker('worker-1', {
      liveness: 'unknown',
      providerLiveness: 'unknown',
      paneState: undefined,
      unchangedSince: undefined,
    });
    const snap = snapshotOf([unknown], [task('1', 'pending')]);

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'], timeoutMinutes: 40 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });
});

describe('team wait: waiting workers', () => {
  const waitingState = (updatedAt: number): ProviderStateRecord => ({
    schema_version: 1,
    provider: 'codex',
    source: 'hook',
    launch_attempt_id: 'attempt-1',
    state: 'waiting',
    reason: 'permission',
    updated_at: iso(updatedAt),
  });

  it('ends with worker_waiting at once, even while the idle pane of the waiting worker looks free', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { paneState: 'idle', providerState: waitingState(T0) })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'] });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_waiting',
      waited_ms: 0,
      workers: [{ worker: 'worker-1', kind: 'waiting', task_ids: ['1'], new: true }],
    });
  });

  it('does not end a wait with team_idle while a reported waiting worker has an idle pane', async () => {
    seedWaitState({ reported: { [`waiting:worker-1:${iso(T0 - MINUTE)}`]: iso(T0) } });
    const snap = snapshotOf(
      [worker('worker-1', { paneState: 'idle', providerState: waitingState(T0 - MINUTE) })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', workers: [{ worker: 'worker-1', kind: 'waiting', new: false }] });
  });

  it('ends with worker_blocked before worker_waiting, and lists both entries', async () => {
    const snap = snapshotOf(
      [
        worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } }),
        worker('worker-2', { providerState: waitingState(T0) }),
      ],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );

    const result = await runWait(cwd, { snapshot: () => snap });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_blocked',
      waited_ms: 0,
      workers: [
        { worker: 'worker-1', kind: 'blocked', new: true },
        { worker: 'worker-2', kind: 'waiting', new: true },
      ],
    });
  });
});

describe('team wait: recovery, silence and closing', () => {
  const recovery = (workerName: string, updatedAt: number): Partial<TeamConfig> => ({
    active_recovery: {
      request_id: 'request-1',
      recovery_id: 'recovery-1',
      worker_name: workerName,
      owner_epoch: 1,
      owner_nonce: 'nonce',
      phase: 'active',
      state_revision: 1,
      created_at: iso(updatedAt),
      updated_at: iso(updatedAt),
    },
  });

  it('does not end while the worker under a fresh recovery is dead and no other worker is', async () => {
    const snap = snapshotOf([dead('worker-1'), worker('worker-2')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], recovery('worker-1', T0)),
      timeoutMinutes: 1,
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('still reports a second dead worker while the recovery of the first is fresh', async () => {
    const snap = snapshotOf(
      [dead('worker-1'), dead('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );

    const result = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], recovery('worker-1', T0)),
    });

    expect(result).toMatchObject({ ok: true, reason: 'worker_dead', waited_ms: TEAM_WAIT_POLL_MS });
    if (!result.ok) throw new Error('expected a reason');
    expect(result.workers.map((entry) => entry.worker)).toEqual(['worker-2']);
  });

  it('counts a recovery record older than five minutes as no recovery', async () => {
    const snap = snapshotOf([dead('worker-1'), worker('worker-2')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], recovery('worker-1', T0 - 6 * MINUTE)),
    });

    expect(result).toMatchObject({ ok: true, reason: 'worker_dead', workers: [{ worker: 'worker-1' }] });
  });

  it('reports worker_silent after 30 minutes without a screen change, and never with a silence of zero', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const silent = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'] });
    expect(silent).toMatchObject({ ok: true, reason: 'worker_silent', waited_ms: 30 * MINUTE });

    const muted = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'], silenceMinutes: 0, timeoutMinutes: 40 });
    expect(muted).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('ends a wait that a newer wait superseded', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      onSleep: () => seedWaitState({ waiter: { token: 'newer-wait', pid: process.pid, process_started_at: null } }),
    });

    expect(result).toMatchObject({ ok: true, reason: 'superseded', waited_ms: TEAM_WAIT_POLL_MS });
  });

  it('ends with team_closed when the config says the team is shutting down', async () => {
    const snap = snapshotOf([dead('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => snap,
      workers: ['worker-1'],
      config: () => config(['worker-1'], { lifecycle_state: 'shutting_down' }),
    });

    expect(result).toMatchObject({ ok: true, reason: 'team_closed', tasks: null, workers: [] });
  });

  it('ends with team_closed and does not recreate the team root when the team is removed mid-wait', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: (at) => {
        if (at > T0) rmSync(root, { recursive: true, force: true });
        return busy;
      },
      workers: ['worker-1'],
      config: (at) => (at > T0 ? null : config(['worker-1'])),
    });

    expect(result).toMatchObject({ ok: true, reason: 'team_closed', tasks: null, workers: [] });
    expect(existsSync(root)).toBe(false);
  });
});

describe('team wait: leader questions', () => {
  const asked = [question('worker-1', 'q1')];
  const busy = snapshotOf(
    [worker('worker-1'), worker('worker-2')],
    [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
  );
  // A lone worker with an idle pane, a pending task that no one owns, and nothing of its own to do.
  const soloIdle = snapshotOf([worker('worker-1', { paneState: 'idle' })], [task('1', 'pending')]);

  it('ends at once with question for a worker with an open question, and lists the question', async () => {
    const result = await runWait(cwd, { snapshot: () => busy, questions: () => asked });

    expect(result).toMatchObject({
      ok: true,
      reason: 'question',
      waited_ms: 0,
      workers: [],
      questions: [{ worker: 'worker-1', message_id: 'q1', text: 'Which branch should I use?', new: true }],
    });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toMatch(/^Answer the question with .+, then run .+ again in the background\.$/);
    expect(result.next).not.toContain('Also check');
    expect(readWaitStateFile().reported).toEqual({ 'question:q1': iso(T0) });
  });

  it('cuts a question text to 500 characters', async () => {
    const result = await runWait(cwd, {
      snapshot: () => busy,
      questions: () => [question('worker-1', 'q1', 'x'.repeat(600))],
    });

    expect(result).toMatchObject({ ok: true, reason: 'question', questions: [{ text: 'x'.repeat(500) }] });
  });

  it('ends a later wait with worker_dead of another worker, and lists the question it has already reported', async () => {
    const first = await runWait(cwd, { snapshot: () => busy, questions: () => asked });
    expect(first).toMatchObject({ ok: true, reason: 'question' });

    const gone = snapshotOf(
      [worker('worker-1'), dead('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );
    const second = await runWait(cwd, { snapshot: () => gone, questions: () => asked });

    expect(second).toMatchObject({
      ok: true,
      reason: 'worker_dead',
      waited_ms: TEAM_WAIT_POLL_MS,
      workers: [{ worker: 'worker-2', kind: 'dead', new: true }],
      questions: [{ worker: 'worker-1', message_id: 'q1', new: false }],
    });
    if (!second.ok) throw new Error(second.error.message);
    expect(second.next).toMatch(/^Also answer the open questions listed in this result\. Recover the worker with .+ again in the background\.$/);
  });

  it('ends all_tasks_finished with the open question listed and the answer note', async () => {
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1')], [task('1', 'completed', 'worker-1')]),
      workers: ['worker-1'],
      questions: () => asked,
    });

    expect(result).toMatchObject({ ok: true, reason: 'all_tasks_finished', questions: [{ message_id: 'q1', new: true }] });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toMatch(/^Also answer the open questions listed in this result\. Review the results and any failed tasks, then run: .+ team shutdown demo$/);
  });

  it('ends with worker_provider_error before question, and still lists the open question', async () => {
    const failed = worker('worker-1', {
      paneState: 'idle',
      providerFailure: { error: 'rate_limit', at: iso(T0), launch_attempt_id: null },
    });
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([failed], [task('1', 'in_progress', 'worker-1')]),
      workers: ['worker-1'],
      questions: () => asked,
    });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_provider_error',
      questions: [{ message_id: 'q1', new: true }],
    });
  });

  it('ends with question for an asker idle for five minutes, before team_idle could come', async () => {
    const idleFiveMinutes = snapshotOf(
      [worker('worker-1', { paneState: 'idle', unchangedSince: iso(T0 - 5 * MINUTE) })],
      [task('1', 'pending')],
    );

    const result = await runWait(cwd, { snapshot: () => idleFiveMinutes, workers: ['worker-1'], questions: () => asked });

    expect(result).toMatchObject({
      ok: true,
      reason: 'question',
      waited_ms: 0,
      questions: [{ worker: 'worker-1', message_id: 'q1', new: true }],
    });
  });

  it('does not end on worker_blocked for a worker with an open question, and does not report its blockage', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });
    const blocked = worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } });

    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([blocked], [task('1', 'in_progress', 'worker-1')]),
      workers: ['worker-1'],
      questions: () => asked,
      timeoutMinutes: 10,
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', workers: [{ worker: 'worker-1', kind: 'blocked', new: true }] });
    expect(readWaitStateFile().reported).toEqual({ 'question:q1': iso(T0) });
  });

  it('does not end on worker_waiting for a worker with an open question', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });
    const waiting: ProviderStateRecord = {
      schema_version: 1,
      provider: 'codex',
      source: 'hook',
      launch_attempt_id: 'attempt-1',
      state: 'waiting',
      reason: 'permission',
      updated_at: iso(T0),
    };

    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1', { providerState: waiting })], [task('1', 'in_progress', 'worker-1')]),
      workers: ['worker-1'],
      questions: () => asked,
      timeoutMinutes: 10,
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', workers: [{ worker: 'worker-1', kind: 'waiting', new: true }] });
    expect(readWaitStateFile().reported).toEqual({ 'question:q1': iso(T0) });
  });

  it('does not end on worker_silent for a worker with an open question, and does not report its silence', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]),
      workers: ['worker-1'],
      questions: () => asked,
      timeoutMinutes: 40,
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: 40 * MINUTE, workers: [{ worker: 'worker-1', kind: 'silent', new: true }] });
    expect(readWaitStateFile().reported).toEqual({ 'question:q1': iso(T0) });
  });

  it('after the answer, a blocked worker alarms at once, also when its blockage was reported before the question', async () => {
    seedWaitState({ reported: { 'blocked:worker-1:needs an answer': iso(T0) } });
    const blocked = worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } });
    const items = [task('1', 'in_progress', 'worker-1')];

    const asking = await runWait(cwd, { snapshot: () => snapshotOf([blocked], items), workers: ['worker-1'], questions: () => asked });
    expect(asking).toMatchObject({ ok: true, reason: 'question' });
    expect(readWaitStateFile().reported).toEqual({ 'question:q1': iso(T0) });

    const answered = await runWait(cwd, { snapshot: () => snapshotOf([blocked], items), workers: ['worker-1'], questions: () => [] });
    expect(answered).toMatchObject({
      ok: true,
      reason: 'worker_blocked',
      waited_ms: 0,
      workers: [{ worker: 'worker-1', kind: 'blocked', new: true }],
      questions: [],
    });
  });

  it('ends with question and lists another worker that is blocked, with the check note', async () => {
    const blockedOther = worker('worker-2', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } });
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([worker('worker-1'), blockedOther], [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')]),
      questions: () => asked,
    });

    expect(result).toMatchObject({ ok: true, reason: 'question', workers: [{ worker: 'worker-2', kind: 'blocked', new: true }] });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).toMatch(/^Also check the workers listed in this result\. Answer the question with .+, then run .+ again in the background\.$/);
  });

  it('leaves out the check note when only the asking worker is listed', async () => {
    const blockedAsker = worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } });
    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([blockedAsker, worker('worker-2')], [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')]),
      questions: () => asked,
    });

    expect(result).toMatchObject({ ok: true, reason: 'question', workers: [{ worker: 'worker-1', kind: 'blocked' }] });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.next).not.toContain('Also check');
  });

  it('does not end on team_idle for a lone worker whose question is already reported, and ends with question two hours later', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });

    const quiet = await runWait(cwd, { snapshot: () => soloIdle, workers: ['worker-1'], questions: () => asked, timeoutMinutes: 10 });
    expect(quiet).toMatchObject({ ok: true, reason: 'timeout', questions: [{ message_id: 'q1', new: false }] });

    const reminded = await runWait(cwd, { snapshot: () => soloIdle, workers: ['worker-1'], questions: () => asked, timeoutMinutes: 180 });
    expect(reminded).toMatchObject({
      ok: true,
      reason: 'question',
      waited_ms: TEAM_WAIT_REMIND_MS,
      questions: [{ message_id: 'q1', new: true }],
    });
  });

  it('reports team_idle three minutes after the lone worker answers its question', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });

    const result = await runWait(cwd, { snapshot: () => soloIdle, workers: ['worker-1'], questions: () => [] });

    expect(result).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: 3 * MINUTE, questions: [] });
  });

  it('ends with worker_not_reporting, not team_idle, three minutes after the answer for a worker with an open task', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });
    const stalled = worker('worker-1', { paneState: 'idle', stallReason: 'no_work_start_evidence', stallDetail: 'the pane is idle' });
    const items = [task('1', 'in_progress', 'worker-1')];

    const asking = await runWait(cwd, {
      snapshot: () => snapshotOf([stalled], items),
      workers: ['worker-1'],
      questions: () => asked,
      timeoutMinutes: 10,
    });
    expect(asking).toMatchObject({ ok: true, reason: 'timeout', workers: [{ worker: 'worker-1', kind: 'not_reporting', new: true }] });

    const answered = await runWait(cwd, { snapshot: () => snapshotOf([stalled], items), workers: ['worker-1'], questions: () => [] });
    expect(answered).toMatchObject({ ok: true, reason: 'worker_not_reporting', waited_ms: 3 * MINUTE });
  });

  it('counts a dead worker with an open question as free, so team_idle still ends the wait', async () => {
    seedWaitState({ reported: { 'dead:worker-1:1': iso(T0), 'question:q1': iso(T0) } });
    const items = [task('1', 'in_progress', 'worker-1'), task('2', 'completed', 'worker-2')];

    const result = await runWait(cwd, {
      snapshot: () => snapshotOf([dead('worker-1'), worker('worker-2', { paneState: 'idle' })], items),
      questions: () => asked,
    });

    expect(result).toMatchObject({
      ok: true,
      reason: 'team_idle',
      waited_ms: 3 * MINUTE,
      questions: [{ worker: 'worker-1', message_id: 'q1', new: false }],
    });
  });

  it('keeps the wait going when the question read fails, and logs the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await runWait(cwd, {
        snapshot: () => busy,
        timeoutMinutes: 1,
        questions: () => {
          throw new Error('mailbox unreadable');
        },
      });

      expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: MINUTE, questions: [] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('mailbox unreadable'));
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the questions of the last good read when a later read fails', async () => {
    seedWaitState({ reported: { 'question:q1': iso(T0) } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await runWait(cwd, {
        snapshot: () => busy,
        timeoutMinutes: 1,
        questions: (at) => {
          if (at > T0) throw new Error('mailbox unreadable');
          return asked;
        },
      });

      expect(result).toMatchObject({ ok: true, reason: 'timeout', questions: [{ message_id: 'q1', new: false }] });
    } finally {
      warn.mockRestore();
    }
  });
});

describe('team wait: remote links', () => {
  const link = (state: 'connected' | 'reconnecting' | 'ended', since: number): NonNullable<SnapshotWorker['remoteLink']> => ({
    host: 'build',
    state,
    since: iso(since),
    launch_attempt_id: 'attempt-1',
    fetched_head: null,
    last_error: null,
  });
  const HELD = "The leader's copy of the worker does not have omc-remote/w1 checked out";

  it('keeps a reconnecting worker quiet for nine minutes and reports worker_remote_disconnected at ten', async () => {
    const snap = snapshotOf([worker('worker-1', { remoteLink: link('reconnecting', T0) })], [task('1', 'in_progress', 'worker-1')]);

    const quiet = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'], timeoutMinutes: 9 });
    expect(quiet).toMatchObject({ ok: true, reason: 'timeout', workers: [] });

    const reported = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1'] });
    expect(reported).toMatchObject({
      ok: true,
      reason: 'worker_remote_disconnected',
      waited_ms: 10 * MINUTE,
      workers: [{ worker: 'worker-1', kind: 'remote_disconnected', task_ids: ['1'], new: true }],
    });
  });

  it('keeps one remote_disconnected entry and no silent or team_idle end for forty minutes of reconnecting', async () => {
    // The wait starts when the report was made: the link has been down for ten minutes, so the entry stays present from the first round.
    seedWaitState({ reported: { 'remote_disconnected:worker-1': iso(T0 + 10 * MINUTE) } });
    // The idle pane of the reconnecting worker must not count as free, and its still screen must not count as silence.
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('reconnecting', T0), paneState: 'idle' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => snap, timeoutMinutes: 40, start: T0 + 10 * MINUTE });

    expect(result).toMatchObject({
      ok: true,
      reason: 'timeout',
      waited_ms: 40 * MINUTE,
      workers: [{ worker: 'worker-1', kind: 'remote_disconnected', new: false }],
    });
  });

  it('does not count an ended worker with an open task as free, and reports worker_remote_disconnected at ten minutes with the steps to recover the worker', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('ended', T0), paneState: 'idle' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );

    // The idle pane of the ended worker must not count as free, so no team_idle ends the wait before the ten minutes.
    const quiet = await runWait(cwd, { snapshot: () => snap, timeoutMinutes: 9 });
    expect(quiet).toMatchObject({ ok: true, reason: 'timeout', workers: [] });

    const reported = await runWait(cwd, { snapshot: () => snap });
    expect(reported).toMatchObject({
      ok: true,
      reason: 'worker_remote_disconnected',
      waited_ms: 10 * MINUTE,
      workers: [{ worker: 'worker-1', kind: 'remote_disconnected', task_ids: ['1'], new: true }],
    });
    expect(reported).toMatchObject({ next: expect.stringContaining("The remote link of worker-1 ended") });
    expect(reported).toMatchObject({ next: expect.stringContaining('Close the panel of worker-1 in your terminal multiplexer.') });
    expect(reported).toMatchObject({
      next: expect.stringContaining(`recover-worker --input '{"team_name":"${TEAM}","worker":"worker-1","request_id":"`),
    });
    expect(reported).toMatchObject({ next: expect.stringContaining('Do not merge its work by hand') });
    expect(reported.ok && reported.next).not.toContain('Remove the cause');
    expect(reported.ok && reported.next).not.toContain('without committing on that branch');
  });

  it('tells the leader to remove the cause of a held branch before it recovers a worker whose ended link has been held for ten minutes', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: { ...link('ended', T0 - 10 * MINUTE), held: HELD }, paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE })];

    const reported = await runWait(cwd, {
      snapshot: () => snap,
      workers: ['worker-1'],
      config: () => config(['worker-1'], { workers: rows, tmux_server_identity: IDENTITY }),
    });

    if (!reported.ok) throw new Error('expected a reason');
    expect(reported).toMatchObject({
      reason: 'worker_remote_disconnected',
      waited_ms: 0,
      workers: [{ worker: 'worker-1', kind: 'remote_disconnected', new: true, reason: expect.stringContaining(HELD) }],
    });
    const cause = reported.next.indexOf("Remove the cause given in the worker's reason in this result first");
    const recover = reported.next.indexOf('recover-worker --input');
    expect(cause).toBeGreaterThanOrEqual(0);
    expect(cause).toBeLessThan(recover);
    expect(reported.next).toContain('without committing on that branch');
    expect(reported.next).toContain('Close the panel of worker-1 by running this command:');
  });

  it('tells the leader that the sync of an ended link has stopped when its branch is held, before ten minutes have passed', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: { ...link('ended', T0 - 5 * MINUTE), held: HELD }, paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE })];

    const result = await runWait(cwd, {
      snapshot: () => snap,
      workers: ['worker-1'],
      config: () => config(['worker-1'], { workers: rows, tmux_server_identity: IDENTITY }),
    });

    if (!result.ok) throw new Error('expected a reason');
    expect(result).toMatchObject({
      reason: 'worker_remote_work_held',
      waited_ms: 0,
      workers: [{ worker: 'worker-1', kind: 'remote_work_held', reason: HELD }],
    });
    expect(result.next).toContain('The remote link of worker-1 has ended, so its sync is over and it will not fetch the commits by itself.');
    expect(result.next).toContain("Remove the cause given in the worker's reason in this result first, without committing on that branch: ");
    expect(result.next).toContain('Close the panel of worker-1 by running this command:');
    expect(result.next).toContain('Do not type /exit or Ctrl+C into its screen');
    expect(result.next).toContain(`recover-worker --input '{"team_name":"${TEAM}","worker":"worker-1","request_id":"`);
  });

  it('keeps one remote_disconnected key while the held branch of an ended link changes its text, so the change does not alarm again', async () => {
    seedWaitState({ reported: { 'remote_disconnected:worker-1': iso(T0 + 10 * MINUTE) } });
    const withHeld = (held: string): TeamSnapshotV2 => snapshotOf(
      [worker('worker-1', { remoteLink: { ...link('ended', T0), held }, paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, {
      snapshot: (at) => withHeld(at < T0 + 12 * MINUTE ? 'first error' : 'second error'),
      workers: ['worker-1'],
      start: T0 + 10 * MINUTE,
      timeoutMinutes: 5,
    });

    expect(result).toMatchObject({
      ok: true,
      reason: 'timeout',
      waited_ms: 5 * MINUTE,
      workers: [{ worker: 'worker-1', kind: 'remote_disconnected', new: false, reason: expect.stringContaining('second error') }],
    });
    expect(Object.keys(readWaitStateFile().reported)).toEqual(['remote_disconnected:worker-1']);
  });

  it('tells the leader to close the remote panel with a command on the tmux socket of the team, and puts the recover command on a line of its own', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('ended', T0), paneState: 'idle' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE }), configWorker('worker-2')];

    const reported = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], { workers: rows, tmux_server_identity: IDENTITY }),
    });

    if (!reported.ok) throw new Error('expected a reason');
    expect(reported.reason).toBe('worker_remote_disconnected');
    expect(reported.next).toContain('Close the panel of worker-1 by running this command:');
    expect(reported.next).toContain("tmux -S '/tmp/omc wait/o-demo.sock' kill-pane -t %3");
    expect(reported.next).toContain('This closes only the view: the agent keeps running on the host.');
    expect(reported.next).toContain('Do not type /exit or Ctrl+C into its screen');
    expect(reported.next).not.toContain("Close the agent's screen");
    // The recover command ends its line with the closing quote, so copying the line gives valid JSON.
    const command = reported.next.split('\n').find((line) => line.includes("recover-worker --input '")) ?? '';
    expect(command.endsWith("'")).toBe(true);
    const json = command.slice(command.indexOf("--input '") + "--input '".length, -1);
    expect(JSON.parse(json)).toEqual({ team_name: TEAM, worker: 'worker-1', request_id: expect.any(String) });
  });

  it('tells the leader to close a remote panel without a command when its pane is not a tmux pane', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('ended', T0), paneState: 'idle' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: 'w1:p1', remote: REMOTE }), configWorker('worker-2')];

    const reported = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], { workers: rows, tmux_server_identity: IDENTITY }),
    });

    if (!reported.ok) throw new Error('expected a reason');
    expect(reported.next).toContain('Close the panel of worker-1 in your terminal multiplexer.');
    expect(reported.next).not.toContain('kill-pane');
    expect(reported.next).toContain('Do not type /exit or Ctrl+C into its screen');
  });

  it('tells the leader to close a remote panel without a command when the team has no tmux socket', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('ended', T0), paneState: 'idle' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE }), configWorker('worker-2')];

    const reported = await runWait(cwd, { snapshot: () => snap, config: () => config(['worker-1', 'worker-2'], { workers: rows }) });

    if (!reported.ok) throw new Error('expected a reason');
    expect(reported.reason).toBe('worker_remote_disconnected');
    expect(reported.next).toContain('Close the panel of worker-1 in your terminal multiplexer.');
    expect(reported.next).not.toContain('kill-pane');
  });

  it('tells the leader to close a remote panel without a command when the panel is dead in this round', async () => {
    const snap = snapshotOf(
      [worker('worker-1', { remoteLink: link('ended', T0), paneState: 'idle', liveness: 'dead' }), worker('worker-2', { paneState: 'idle' })],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE }), configWorker('worker-2')];

    const reported = await runWait(cwd, {
      snapshot: () => snap,
      config: () => config(['worker-1', 'worker-2'], { workers: rows, tmux_server_identity: IDENTITY }),
    });

    if (!reported.ok) throw new Error('expected a reason');
    expect(reported.reason).toBe('worker_remote_disconnected');
    expect(reported.next).toContain('Close the panel of worker-1 in your terminal multiplexer.');
    expect(reported.next).not.toContain('kill-pane');
  });

  it('gives a dead remote worker only the recover command, not the tasks to finish by hand', async () => {
    const snap = snapshotOf([dead('worker-1'), worker('worker-2')], [task('1', 'in_progress', 'worker-1')]);
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE }), configWorker('worker-2')];

    const result = await runWait(cwd, { snapshot: () => snap, config: () => config(['worker-1', 'worker-2'], { workers: rows }) });

    if (!result.ok) throw new Error('expected a reason');
    expect(result).toMatchObject({ reason: 'worker_dead', workers: [{ worker: 'worker-1' }] });
    expect(result.next).toContain('recover-worker');
    expect(result.next).not.toContain('without committing on that branch');
    expect(result.next).not.toContain('finish its tasks yourself');
  });

  it('names the local and the remote dead workers apart when both are dead in one round', async () => {
    const snap = snapshotOf(
      [dead('worker-1'), dead('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );
    const rows = [configWorker('worker-1'), configWorker('worker-2', { pane_id: '%3', remote: REMOTE })];

    const result = await runWait(cwd, { snapshot: () => snap, config: () => config(['worker-1', 'worker-2'], { workers: rows }) });

    if (!result.ok) throw new Error('expected a reason');
    expect(result).toMatchObject({ reason: 'worker_dead' });
    expect(result.next).toContain('You may finish the tasks of worker-1 yourself');
    expect(result.next).toContain('do not finish the tasks of worker-2 by hand');
  });

  it('keeps the advice to finish the tasks of a dead local worker', async () => {
    const snap = snapshotOf([dead('worker-1'), worker('worker-2')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, { snapshot: () => snap, workers: ['worker-1', 'worker-2'] });

    if (!result.ok) throw new Error('expected a reason');
    expect(result).toMatchObject({ reason: 'worker_dead', workers: [{ worker: 'worker-1' }] });
    expect(result.next).toContain('or finish its tasks yourself');
  });

  const heldError = 'The leader\'s copy of the worker does not have omc-remote/w1 checked out';
  const heldLink = (since: number): NonNullable<SnapshotWorker['remoteLink']> => ({ ...link('connected', since), held: heldError });

  it('tells the leader to remove the held cause before it recovers a dead remote worker, and names the cause in its reason', async () => {
    const snap = snapshotOf(
      [dead('worker-1', { remoteLink: heldLink(T0) }), worker('worker-2')],
      [task('1', 'in_progress', 'worker-1')],
    );
    const rows = [configWorker('worker-1', { pane_id: '%3', remote: REMOTE }), configWorker('worker-2')];

    const result = await runWait(cwd, { snapshot: () => snap, config: () => config(['worker-1', 'worker-2'], { workers: rows }) });

    if (!result.ok) throw new Error('expected a reason');
    expect(result).toMatchObject({
      reason: 'worker_dead',
      workers: [{ worker: 'worker-1', kind: 'dead', reason: `the worker process has exited; branch held: ${heldError}` }],
    });
    const cause = result.next.indexOf("Remove the cause given in the worker's reason in this result first");
    const recover = result.next.indexOf('recover-worker');
    expect(cause).toBeGreaterThanOrEqual(0);
    expect(cause).toBeLessThan(recover);
    expect(result.next).toContain('without committing on that branch');
    expect(result.next).not.toContain('finish its tasks yourself');
  });

  it('keeps one dead key while the held branch of a dead worker changes its text, so the change does not alarm again', async () => {
    seedWaitState({ reported: { 'dead:worker-1:1': iso(T0 + 10 * MINUTE) } });
    const withHeld = (held: string): TeamSnapshotV2 => snapshotOf(
      [dead('worker-1', { remoteLink: { ...heldLink(T0), held } }), worker('worker-2')],
      [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')],
    );

    const result = await runWait(cwd, {
      snapshot: (at) => withHeld(at < T0 + 12 * MINUTE ? 'first error' : 'second error'),
      start: T0 + 10 * MINUTE,
      timeoutMinutes: 5,
    });

    expect(result).toMatchObject({
      ok: true,
      reason: 'timeout',
      waited_ms: 5 * MINUTE,
      workers: [{ worker: 'worker-1', kind: 'dead', new: false, reason: expect.stringContaining('second error') }],
    });
    expect(Object.keys(readWaitStateFile().reported)).toEqual(['dead:worker-1:1']);
  });

  it('ends once with worker_remote_work_held for a held error, and stays quiet while that error is still reported', async () => {
    const held = snapshotOf([worker('worker-1', { remoteLink: heldLink(T0 - 5 * MINUTE) })], [task('1', 'in_progress', 'worker-1')]);

    const first = await runWait(cwd, { snapshot: () => held, workers: ['worker-1'] });

    expect(first).toMatchObject({
      ok: true,
      reason: 'worker_remote_work_held',
      waited_ms: 0,
      workers: [{ worker: 'worker-1', kind: 'remote_work_held', reason: heldError, task_ids: ['1'], new: true }],
      next: expect.stringContaining('The leader\'s worker branch'),
    });
    expect(Object.keys(readWaitStateFile().reported)).toEqual([`remote_work_held:worker-1:${heldError}`]);

    const quiet = await runWait(cwd, { snapshot: () => held, workers: ['worker-1'], timeoutMinutes: 10 });
    expect(quiet).toMatchObject({
      ok: true,
      reason: 'timeout',
      workers: [{ worker: 'worker-1', kind: 'remote_work_held', new: false }],
    });
  });

  it('alarms again with worker_remote_work_held once the held error has been gone for two rounds and is back', async () => {
    const items = [task('1', 'in_progress', 'worker-1')];
    seedWaitState({ reported: { [`remote_work_held:worker-1:${heldError}`]: iso(T0) } });
    const clear = snapshotOf([worker('worker-1', { remoteLink: link('connected', T0 - 5 * MINUTE) })], items);
    const held = snapshotOf([worker('worker-1', { remoteLink: heldLink(T0 - 5 * MINUTE) })], items);

    const result = await runWait(cwd, {
      snapshot: (at) => (at === T0 || at >= T0 + 3 * TEAM_WAIT_POLL_MS ? held : clear),
      workers: ['worker-1'],
    });

    expect(result).toMatchObject({
      ok: true,
      reason: 'worker_remote_work_held',
      waited_ms: 3 * TEAM_WAIT_POLL_MS,
      workers: [{ worker: 'worker-1', kind: 'remote_work_held', new: true }],
    });
  });

  it('does not end with team_idle for a worker with held work and an idle pane', async () => {
    seedWaitState({ reported: { [`remote_work_held:worker-1:${heldError}`]: iso(T0) } });
    const held = snapshotOf([worker('worker-1', { remoteLink: heldLink(T0 - 5 * MINUTE), paneState: 'idle' })], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, { snapshot: () => held, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: 10 * MINUTE });
  });

  it('does not end with team_idle for held work whose blocked status hides the held entry and whose pane is idle', async () => {
    seedWaitState({ reported: { 'blocked:worker-1:needs an answer': iso(T0) } });
    const blockedAndHeld = snapshotOf(
      [
        worker('worker-1', {
          remoteLink: heldLink(T0 - 5 * MINUTE),
          paneState: 'idle',
          status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) },
        }),
      ],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => blockedAndHeld, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: 10 * MINUTE });
  });

  it('reports team_idle three minutes after held work whose only open task cannot start', async () => {
    seedWaitState({ reported: { [`remote_work_held:worker-1:${heldError}`]: iso(T0) } });
    // Task 1 failed for good, so task 2 waits behind it: the worker has an open task, but none of its work can start.
    const items = [task('1', 'failed', 'worker-1'), { ...task('2', 'pending', 'worker-1'), depends_on: ['1'] }];
    const held = snapshotOf([worker('worker-1', { remoteLink: heldLink(T0 - 5 * MINUTE), paneState: 'idle' })], items);

    const result = await runWait(cwd, { snapshot: () => held, workers: ['worker-1'], timeoutMinutes: 10 });

    expect(result).toMatchObject({ ok: true, reason: 'team_idle', waited_ms: 3 * MINUTE });
  });
});

describe('team wait: takeover and state', () => {
  // A live identity is needed for a waiter that another wait must not take over; null means an unknown identity, which counts as dead.
  const live = currentProcessStartIdentity(process.pid);

  afterEach(() => {
    lockHooks.beforeLock = undefined;
  });

  it.skipIf(live === null)('ends superseded, without taking over the dead waiter, when a live wait takes the file before the takeover write', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
    seedWaitState({ waiter: { token: 'dead-wait', pid: 999_999, process_started_at: null } });
    lockHooks.beforeLock = () => seedWaitState({ waiter: { token: 'newer-wait', pid: process.pid, process_started_at: live } });

    const result = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'] });

    expect(result).toMatchObject({ ok: true, reason: 'superseded', waited_ms: 0 });
    expect(readWaitStateFile().waiter).toMatchObject({ token: 'newer-wait' });
  });

  it('keeps the reported that another writer put in the file between the read and the takeover', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
    seedWaitState({ waiter: { token: 'dead-wait', pid: 999_999, process_started_at: null } });
    lockHooks.beforeLock = () => seedWaitState({
      waiter: { token: 'dead-wait', pid: 999_999, process_started_at: null },
      reported: { 'blocked:worker-1:needs an answer': iso(T0) },
    });
    const seen: Array<Record<string, string>> = [];

    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      timeoutMinutes: 1,
      onSleep: () => seen.push(readWaitStateFile().reported),
    });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
    expect(seen[0]).toEqual({ 'blocked:worker-1:needs an answer': iso(T0) });
  });

  it.skipIf(live === null)('takes over the live waiter seen at startup when the startup write failed', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
    seedWaitState({ waiter: { token: 'old-wait', pid: process.pid, process_started_at: live } });
    writeFaults.failNext = 1;
    const seen: unknown[] = [];

    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      timeoutMinutes: 1,
      onSleep: () => seen.push(readWaitStateFile().waiter),
    });

    expect(writeFaults.failNext).toBe(0);
    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: MINUTE });
    expect(seen[0]).toMatchObject({ pid: process.pid });
    expect(seen[0]).not.toMatchObject({ token: 'old-wait' });
  });

  it.skipIf(live === null)('ends superseded without merging its reported into the file, when a live wait takes the file before the startup write', async () => {
    lockHooks.beforeLock = () => seedWaitState({ waiter: { token: 'newer-wait', pid: process.pid, process_started_at: live } });
    const blocked = snapshotOf(
      [worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: () => blocked, workers: ['worker-1'] });

    expect(result).toMatchObject({ ok: true, reason: 'superseded', waited_ms: 0 });
    expect(readWaitStateFile()).toMatchObject({ waiter: { token: 'newer-wait' } });
    expect(readWaitStateFile().reported).toEqual({});
  });

  it('does not report superseded when the first takeover fails over a dead waiter', async () => {
    seedWaitState({ waiter: { token: 'dead-wait', pid: 999_999, process_started_at: null } });
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
    const seen: unknown[] = [];
    writeFaults.failNext = 1;

    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      timeoutMinutes: 1,
      onSleep: () => seen.push(readWaitStateFile().waiter),
    });

    expect(writeFaults.failNext).toBe(0);
    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: MINUTE });
    expect(seen[0]).toMatchObject({ pid: process.pid });
  });

  it('does not let an older wait overwrite a newer waiter written during its round', async () => {
    // The stale reported key is dropped in the second round, so that round really tries to write.
    seedWaitState({ reported: { 'silent:worker-1': iso(T0) } });
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: (at) => {
        if (at === T0 + TEAM_WAIT_POLL_MS) {
          seedWaitState({ waiter: { token: 'newer-wait', pid: process.pid, process_started_at: null } });
        }
        return busy;
      },
      workers: ['worker-1'],
    });

    expect(result).toMatchObject({ ok: true, reason: 'superseded', waited_ms: 2 * TEAM_WAIT_POLL_MS });
    expect(readWaitStateFile().waiter).toMatchObject({ token: 'newer-wait' });
  });

  it('reports state_unreadable when the team config cannot be read', async () => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => busy,
      config: () => {
        throw new Error('invalid_persisted_state');
      },
    });

    expect(result).toEqual({
      ok: false,
      error: { code: 'state_unreadable', message: `Team state for ${TEAM} cannot be read: invalid_persisted_state` },
    });
  });
});

describe('team wait: sleep', () => {
  // The owner's identity is this test process; a pid that does not exist is a dead owner.
  const identity = currentProcessStartIdentity(process.pid) ?? '';
  const sleeping = (phase: TeamSleepState['phase'], pid = process.pid): TeamSleepState => ({
    phase,
    reason: 'user',
    owner: { pid, process_started_at: identity },
    requested_at: iso(T0),
    updated_at: iso(T0),
  });
  const items = [task('1', 'in_progress', 'worker-1'), task('2', 'in_progress', 'worker-2')];
  // The sleep is in progress for the first two rounds, then the team reads as asleep.
  const settled = (at: number, phase: TeamSleepState['phase']): TeamSleepState =>
    sleeping(at < T0 + 2 * TEAM_WAIT_POLL_MS ? phase : 'asleep');
  // The monitor flags the workers stopped on purpose by the sleep of their team, as monitorTeamV2 does.
  const monitored = (snapshot: TeamSnapshotV2, cfg: TeamConfig): TeamSnapshotV2 => ({
    ...snapshot,
    workers: snapshot.workers.map((w) => (sleepStopsWorkers(cfg) ? { ...w, stoppedOnPurpose: true as const } : w)),
  });

  it.each(['stopping', 'waking'] as const)(
    'does not end a %s team with a live owner on its dead worker, and ends with team_asleep once asleep',
    async (phase) => {
      const partly = snapshotOf([worker('worker-1'), dead('worker-2')], items);

      const result = await runWait(cwd, {
        snapshot: (at) => monitored(partly, config(['worker-1', 'worker-2'], { sleep: settled(at, phase) })),
        config: (at) => config(['worker-1', 'worker-2'], { sleep: settled(at, phase) }),
      });

      expect(result).toMatchObject({ ok: true, reason: 'team_asleep', waited_ms: 2 * TEAM_WAIT_POLL_MS, workers: [] });
    },
  );

  it('does not end a stopping team with a live owner when every worker is dead', async () => {
    const allGone = snapshotOf([dead('worker-1'), dead('worker-2')], items);

    const result = await runWait(cwd, {
      snapshot: (at) => monitored(allGone, config(['worker-1', 'worker-2'], { sleep: settled(at, 'stopping') })),
      config: (at) => config(['worker-1', 'worker-2'], { sleep: settled(at, 'stopping') }),
    });

    expect(result).toMatchObject({ ok: true, reason: 'team_asleep', waited_ms: 2 * TEAM_WAIT_POLL_MS });
  });

  it.each<['stopping' | 'waking', RegExp]>([
    ['stopping', /^The sleep of the team stopped before it finished\. Run .*team sleep demo again, or .*team wake demo to bring the team back\.$/],
    ['waking', /^The wake of the team stopped before it finished\. Run .*team wake demo to finish it\.$/],
  ])(
    'ends a %s team whose owner is dead at once with sleep_interrupted, not with worker_dead',
    async (phase, next) => {
      const cfg = config(['worker-1', 'worker-2'], { sleep: sleeping(phase, 999_999) });
      const partly = monitored(snapshotOf([worker('worker-1'), dead('worker-2')], items), cfg);

      const result = await runWait(cwd, { snapshot: () => partly, config: () => cfg });

      expect(result).toMatchObject({ ok: true, reason: 'sleep_interrupted', waited_ms: 0, workers: [] });
      expect(result.ok && result.next).toMatch(next);
    },
  );

  it('flags the workers of a sleep as stopped on purpose, except under a dead owner that is stopping or waking', () => {
    const flagged = (sleep: TeamSleepState | undefined): boolean => sleepStopsWorkers(config(['worker-1'], sleep ? { sleep } : {}));

    expect(flagged(sleeping('stopping'))).toBe(true);
    expect(flagged(sleeping('waking'))).toBe(true);
    expect(flagged(sleeping('stopping', 999_999))).toBe(false);
    expect(flagged(sleeping('waking', 999_999))).toBe(false);
    expect(flagged(sleeping('partial', 999_999))).toBe(true);
    expect(flagged(sleeping('asleep', 999_999))).toBe(true);
    expect(flagged(undefined)).toBe(false);
  });

  it.each(['asleep', 'partial'] as const)('ends at once with team_asleep when the team is %s', async (phase) => {
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      config: () => config(['worker-1'], { sleep: sleeping(phase) }),
    });

    expect(result).toMatchObject({ ok: true, reason: 'team_asleep', waited_ms: 0 });
    expect(result.ok && result.next).toMatch(/^The team is asleep\. Run .*team wake demo\.$/);
  });
});

describe('team wait: mail retry', () => {
  const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
  const redrive = redriveMocks.redriveMailboxNotifications;

  beforeEach(() => {
    redrive.mockClear();
  });

  afterEach(() => {
    redrive.mockClear();
    redrive.mockResolvedValue({ attempted: 0, notified: 0 });
  });

  it('redrives the mail once per round, for the team and its directory, until the wait ends', async () => {
    const result = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'], timeoutMinutes: 1 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: MINUTE });
    expect(redrive).toHaveBeenCalledTimes(13);
    expect(redrive).toHaveBeenCalledWith(TEAM, cwd);
  });

  it('does not redrive once the team has closed', async () => {
    const result = await runWait(cwd, {
      snapshot: () => busy,
      workers: ['worker-1'],
      config: (at) => (at < T0 + 2 * TEAM_WAIT_POLL_MS
        ? config(['worker-1'])
        : config(['worker-1'], { lifecycle_state: 'stopped' })),
    });

    expect(result).toMatchObject({ ok: true, reason: 'team_closed' });
    expect(redrive).toHaveBeenCalledTimes(2);
  });

  it('keeps the wait going when the redrive fails, and logs the failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    redrive.mockRejectedValue(new Error('redrive failed'));
    try {
      const result = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'], timeoutMinutes: 1 });

      expect(result).toMatchObject({ ok: true, reason: 'timeout', waited_ms: MINUTE });
      expect(redrive).toHaveBeenCalledTimes(13);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('redrive failed'));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('team wait: monitor failures, state and errors', () => {
  const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);

  it('keeps waiting through eleven monitor failures and fails on the twelfth', async () => {
    const failing = await runWait(cwd, {
      workers: ['worker-1'],
      snapshot: () => new Error('boom'),
    });
    expect(failing).toMatchObject({ ok: false, error: { code: 'monitor_failed', message: 'boom' } });

    const recovering = await runWait(cwd, {
      workers: ['worker-1'],
      snapshot: (at) => (at < T0 + 11 * TEAM_WAIT_POLL_MS ? new Error('boom') : busy),
      timeoutMinutes: 1,
    });
    expect(recovering).toMatchObject({ ok: true, reason: 'timeout' });
  });

  it('keeps a reported key that another writer added before a monitor failure, when the wait ends with that failure', async () => {
    const result = await runWait(cwd, {
      workers: ['worker-1'],
      snapshot: (at) => {
        if (at === T0) seedWaitState({ ...readWaitStateFile(), reported: { 'silent:worker-1': iso(T0) } });
        return new Error('boom');
      },
    });

    expect(result).toMatchObject({ ok: false, error: { code: 'monitor_failed' } });
    expect(readWaitStateFile().reported).toEqual({ 'silent:worker-1': iso(T0) });
    expect(readWaitStateFile().waiter).toBeUndefined();
  });

  it('reports a running wait only for a waiter with a valid process identity', async () => {
    seedWaitState({ waiter: { token: 'without-identity', pid: process.pid, process_started_at: null } });
    expect(await isTeamWaitRunning(TEAM, cwd)).toBe(false);

    const identity = currentProcessStartIdentity(process.pid);
    seedWaitState({ waiter: { token: 'with-identity', pid: process.pid, process_started_at: identity } });
    expect(await isTeamWaitRunning(TEAM, cwd)).toBe(identity !== null);
  });

  it('removes its own waiter when it ends and drops a reported key absent for two rounds', async () => {
    seedWaitState({ reported: { 'silent:worker-1': iso(T0 - 3 * 60 * MINUTE) } });
    const result = await runWait(cwd, { snapshot: () => busy, workers: ['worker-1'], timeoutMinutes: 1 });

    expect(result).toMatchObject({ ok: true, reason: 'timeout' });
    expect(readWaitStateFile().waiter).toBeUndefined();
    expect(readWaitStateFile().reported).toEqual({});
  });

  it('does not bring back a reported key that its last round dropped, when the wait ends in that round', async () => {
    seedWaitState({ reported: { 'silent:worker-1': iso(T0 - 3 * 60 * MINUTE) } });
    const busy = snapshotOf([worker('worker-1')], [task('1', 'in_progress', 'worker-1')]);
    const blocked = snapshotOf(
      [worker('worker-1', { status: { state: 'blocked', reason: 'needs an answer', updated_at: iso(T0) } })],
      [task('1', 'in_progress', 'worker-1')],
    );

    const result = await runWait(cwd, { snapshot: (at) => (at === T0 ? busy : blocked), workers: ['worker-1'] });

    expect(result).toMatchObject({ ok: true, reason: 'worker_blocked', waited_ms: TEAM_WAIT_POLL_MS });
    expect(readWaitStateFile().reported).toEqual({ 'blocked:worker-1:needs an answer': iso(T0 + TEAM_WAIT_POLL_MS) });
  });

  it('reports team_not_found when the team has no config', async () => {
    const result = await runWait(cwd, { snapshot: () => busy, config: () => null });

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'team_not_found', message: `No team state found for ${TEAM}` },
    });
  });

  it('reports runtime_v2_required when runtime v2 is switched off', async () => {
    const previous = process.env.OMC_RUNTIME_V2;
    process.env.OMC_RUNTIME_V2 = '0';
    try {
      const result = await runWait(cwd, { snapshot: () => busy });
      expect(result).toMatchObject({ ok: false, error: { code: 'runtime_v2_required' } });
    } finally {
      if (previous === undefined) delete process.env.OMC_RUNTIME_V2;
      else process.env.OMC_RUNTIME_V2 = previous;
    }
  });
});
