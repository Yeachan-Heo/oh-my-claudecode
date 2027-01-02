import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamConfig } from '../monitor.js';
import { readTeamEvents } from '../events.js';
import { hostBootNow } from '../host-boot.js';
import { classifyAllDeadRecoveryEvidence } from '../runtime-cli.js';
import { sleepStopsWorkers } from '../runtime-v2.js';
import { removeWorkerContainer } from '../model-contract.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { leaderProcessOf } from '../team-leader.js';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';
import { sleepTeam } from '../team-sleep.js';
import type { TeamConfig, TeamLeaderProcess, TeamRecoveryAttempt, TeamRuntimeOwnerEpoch, WorkerInfo, WorkerLaunchDescriptor, WorkerParked } from '../types.js';
import { retireAndCleanupCurrentWorkerLaunchAttempt } from '../worker-launch-ack.js';

const state = vi.hoisted(() => ({
  /** Pane liveness read by the owned-pane checks after the cleanup, keyed by pane id. */
  liveness: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  /** Provider state read after the cleanup, keyed by worker name. */
  provider: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  /** What the cleanup of a worker's launch returns, keyed by worker name; true when absent. */
  cleanupReturns: new Map<string, boolean>(),
  /** Workers whose checkpoint fails. */
  checkpointFails: new Set<string>(),
  /** The owned-pane stops, checkpoints and cleanups, in the order they ran. */
  events: [] as string[],
  /** The next final write (asleep or partial) is interrupted before it is saved. */
  interruptFinalWrite: false,
  /** Workers whose launch is retired by the real retirement, which reads the launch files of the test. */
  realRetire: new Set<string>(),
  /** Workers whose container removal fails. */
  containerFails: new Set<string>(),
  /** Descendants the pane tree termination names as still running; none when empty. */
  survivors: [] as number[],
  /** Conversation each worker resolves to, keyed by worker name. */
  conversations: new Map<string, unknown>(),
  tasks: [] as Array<{ id: string; owner?: string; status: string }>,
  killed: [] as string[],
  /** Next final config write loses its revision race once, after another writer changed the config on disk. */
  loseFinalRevision: false,
  configFile: '',
}));

vi.mock('../monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../monitor.js')>();
  return {
    ...actual,
    saveTeamConfigAtRevision: vi.fn(async (...args: Parameters<typeof actual.saveTeamConfigAtRevision>) => {
      const [config, expectedRevision, cwd, afterCommit, options] = args;
      if (state.interruptFinalWrite && (config.sleep?.phase === 'asleep' || config.sleep?.phase === 'partial')) {
        state.interruptFinalWrite = false;
        throw new Error('interrupted before the final write');
      }
      if (state.loseFinalRevision && (config.sleep?.phase === 'asleep' || config.sleep?.phase === 'partial')) {
        state.loseFinalRevision = false;
        // Another writer commits a change to a field this sleep does not own, at the next revision.
        const current = JSON.parse(readFileSync(state.configFile, 'utf8')) as TeamConfig;
        writeFileSync(state.configFile, JSON.stringify({ ...current, next_task_id: 42, state_revision: (current.state_revision ?? 0) + 1 }));
        return false;
      }
      return actual.saveTeamConfigAtRevision(config, expectedRevision, cwd, afterCommit, options);
    }),
  };
});

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  getOwnedWorkerLiveness: vi.fn(async (ownership: { paneId: string }) => state.liveness.get(ownership.paneId) ?? 'unknown'),
  killOwnedWorkerPane: vi.fn(async (ownership: { paneId: string }) => {
    state.killed.push(ownership.paneId);
  }),
}));

vi.mock('../runtime-v2.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime-v2.js')>();
  return {
    ...actual,
    // A case names the descendants its pane tree termination leaves running; without them the real fence is used.
    paneTreeFence: (ownership: Parameters<typeof actual.paneTreeFence>[0]) => state.survivors.length > 0
      ? { read: async () => undefined, terminate: async () => [{ outcome: 'unverifiable' as const, survivors: state.survivors }] }
      : actual.paneTreeFence(ownership),
    // Ownership of a worker's pane comes from its config; the tmux identity check is not what these cases exercise.
    configuredPaneOwnership: (config: { tmux_session?: string }, worker: { pane_id?: string }) => worker.pane_id
      ? { provider: 'tmux', providerTarget: config.tmux_session, paneId: worker.pane_id, splitTarget: '', leaderPaneId: '', reservedPaneIds: [], source: 'adopted' }
      : null,
  };
});

vi.mock('../worker-launch-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../worker-launch-ack.js')>();
  return {
    ...actual,
    retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (attempt: Parameters<typeof actual.retireAndCleanupCurrentWorkerLaunchAttempt>[0], reason: string, cleanup: () => Promise<boolean>, beforeProviderTermination?: Parameters<typeof actual.retireAndCleanupCurrentWorkerLaunchAttempt>[3]) => {
      state.events.push(`retire:${attempt.worker_name}`);
      if (state.realRetire.has(attempt.worker_name)) return actual.retireAndCleanupCurrentWorkerLaunchAttempt(attempt, reason, cleanup, beforeProviderTermination);
      const cleaned = await cleanup();
      return cleaned && (state.cleanupReturns.get(attempt.worker_name) ?? true);
    }),
    observeWorkerLaunchProvider: vi.fn(async (attempt: { worker_name: string }) => state.provider.get(attempt.worker_name) ?? 'unknown'),
  };
});

vi.mock('../worker-conversation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-conversation.js')>()),
  resolveWorkerConversation: vi.fn(async (_config: unknown, worker: { name: string }) => state.conversations.get(worker.name) ?? null),
}));

vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-checkpoint.js')>()),
  ensureRuntimeCheckpoints: vi.fn(async (_teamName: string, workerName: string) => {
    state.events.push(`checkpoint:${workerName}`);
    return state.checkpointFails.has(workerName) ? [{ taskId: '3', ok: false as const, error: 'malformed' as const }] : [];
  }),
}));

vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamListTasks: vi.fn(async () => state.tasks),
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../model-contract.js')>()),
  removeWorkerContainer: vi.fn((_descriptor: unknown, _teamName: string, workerName: string) => {
    if (state.containerFails.has(workerName)) throw new Error('team_container_remove_failed');
  }),
}));

const teamName = 'sleep-team';
const INSTANCE = '11111111-1111-4111-8111-111111111111';
const OTHER_INSTANCE = '22222222-2222-4222-8222-222222222222';
const DEAD_PID = 999_999;
/** The pid of a provider that exited and was reaped; no process of this number is probed by these cases. */
const EXITED_PID = 4242;
const parkedAt = '2026-12-31T06:00:00.000Z';
const LAUNCH_NONCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
/** The launch attempt a worker of these tests was launched under; its identity is written with the config. */
const attemptIdOf = (workerName: string): string => `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${workerName.slice(-1)}`;
const CONTAINER_LAUNCH: WorkerLaunchDescriptor = { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] };

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousStateDir: string | undefined;

const configPath = (): string => absPath(cwd, TeamPaths.config(teamName));

function worker(name: string, paneId: string | undefined, fields: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name,
    index: Number(name.slice(-1)),
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'claude',
    launch_attempt_id: attemptIdOf(name),
    ...(paneId === undefined ? {} : { pane_id: paneId }),
    ...fields,
  };
}

function baseConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: teamName,
    instance_id: INSTANCE,
    lifecycle_state: 'active',
    task: 'team sleep test',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [worker('worker-1', '%1'), worker('worker-2', '%2')],
    created_at: '2026-12-31T00:00:00.000Z',
    tmux_session: 'sleep-team:0',
    leader_session_id: 'session-1',
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    state_revision: 1,
    ...overrides,
  };
}

function parkedRecord(fields: Partial<WorkerParked> = {}): WorkerParked {
  return { pane_id: '%9', reason: 'sleep', interrupted: false, parked_at: parkedAt, conversation: null, ...fields };
}

function sleepState(phase: 'stopping' | 'partial' | 'asleep' | 'waking', owner: { pid: number; process_started_at: string }) {
  return { phase, reason: 'user' as const, owner, requested_at: parkedAt, updated_at: parkedAt };
}

/** The launch identity a worker's launch writes; the loader reads it as the proof of the launch the worker names. */
function writeLaunchIdentity(workerName: string, paneId: string, attemptId: string): void {
  const path = absPath(cwd, TeamPaths.workerLaunchExpected(teamName, workerName, attemptId));
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schema_version: 1,
    attempt_id: attemptId,
    nonce: LAUNCH_NONCE,
    instance_id: INSTANCE,
    team_name: teamName,
    worker_name: workerName,
    pane_id: paneId,
    provider: 'claude',
    created_at: parkedAt,
  }));
}

function dropLaunchIdentity(workerName: string): void {
  rmSync(absPath(cwd, TeamPaths.workerLaunchExpected(teamName, workerName, attemptIdOf(workerName))));
}

/** A launch whose provider has exited and was reaped: the current pointer, the accepted decision and the provider's terminal record. */
function writeExitedLaunch(workerName: string, paneId: string): void {
  const attemptId = attemptIdOf(workerName);
  const identity = {
    schema_version: 1,
    attempt_id: attemptId,
    nonce: LAUNCH_NONCE,
    instance_id: INSTANCE,
    team_name: teamName,
    worker_name: workerName,
    pane_id: paneId,
    provider: 'claude',
    created_at: parkedAt,
  };
  const started = absPath(cwd, TeamPaths.workerLaunchStarted(teamName, workerName, attemptId));
  const records: Array<[string, unknown]> = [
    [absPath(cwd, TeamPaths.workerLaunchCurrent(teamName, workerName)), identity],
    [absPath(cwd, TeamPaths.workerLaunchDecision(teamName, workerName, attemptId)), { ...identity, kind: 'worker_launch_decision', decision: 'accepted', written_at: parkedAt }],
    [started, { ...identity, kind: 'worker_launch_provider_started', pid: EXITED_PID, process_start_identity: `linux:${EXITED_PID}`, process_group_id: EXITED_PID, written_at: parkedAt }],
    [`${started}.terminal`, {
      ...identity,
      kind: 'worker_launch_provider_terminal',
      outcome: 'exit',
      cleanup_verified: true,
      child_reaped: true,
      pid: EXITED_PID,
      process_start_identity: `linux:${EXITED_PID}`,
      process_group_id: EXITED_PID,
      exit_code: 0,
      signal: null,
      written_at: parkedAt,
    }],
  ];
  for (const [path, value] of records) {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify(value));
  }
}

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
  for (const worker of config.workers) {
    if (worker.pane_id && worker.launch_attempt_id) writeLaunchIdentity(worker.name, worker.pane_id, worker.launch_attempt_id);
  }
}

function readConfigFile(): TeamConfig {
  return JSON.parse(readFileSync(configPath(), 'utf8')) as TeamConfig;
}

function sleep(overrides: Partial<Parameters<typeof sleepTeam>[2]> = {}) {
  return sleepTeam(teamName, cwd, { instanceId: INSTANCE, reason: 'user', ...overrides });
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'team-sleep-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  vi.clearAllMocks();
  state.liveness.clear();
  state.provider.clear();
  state.cleanupReturns.clear();
  state.checkpointFails.clear();
  state.events = [];
  state.interruptFinalWrite = false;
  state.containerFails.clear();
  state.survivors = [];
  state.realRetire.clear();
  state.conversations.clear();
  state.tasks = [];
  state.killed = [];
  state.loseFinalRevision = false;
  state.configFile = configPath();
  state.liveness.set('%1', 'dead');
  state.liveness.set('%2', 'dead');
  state.provider.set('worker-1', 'dead');
  state.provider.set('worker-2', 'dead');
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousStateDir;
  rmSync(cwd, { recursive: true, force: true });
});

describe('sleepTeam', () => {
  it('puts two stopped workers to sleep: no pane_id, conversation parked, tasks and worktrees kept', async () => {
    writeConfig(baseConfig());
    state.tasks = [
      { id: '3', owner: 'worker-1', status: 'in_progress' },
      { id: '5', owner: 'worker-2', status: 'pending' },
    ];
    state.conversations.set('worker-1', { provider: 'claude', session_id: 's-1', transcript_path: null });
    const taskFile = join(cwd, 'task-3.json');
    const worktree = join(cwd, 'worktree-worker-1');
    writeFileSync(taskFile, '{}');
    mkdirSync(worktree);

    const result = await sleep();

    expect(result).toEqual({
      outcome: 'asleep',
      workers: [
        { name: 'worker-1', stopped: true, resumable: true },
        { name: 'worker-2', stopped: true, resumable: false },
      ],
    });
    const config = readConfigFile();
    expect(config.sleep?.phase).toBe('asleep');
    expect(config.lifecycle_state).toBe('active');
    expect(config.workers[0]).not.toHaveProperty('pane_id');
    expect(config.workers[0]!.parked).toEqual({
      pane_id: '%1',
      reason: 'sleep',
      interrupted: true,
      parked_at: expect.any(String),
      conversation: { provider: 'claude', session_id: 's-1', transcript_path: null },
    });
    expect(config.workers[1]).not.toHaveProperty('pane_id');
    expect(config.workers[1]!.parked).toMatchObject({ pane_id: '%2', interrupted: false, conversation: null });
    expect(existsSync(taskFile)).toBe(true);
    expect(existsSync(worktree)).toBe(true);
    expect(killed()).toEqual(['%1', '%2']);
    await expect(readTeamConfig(teamName, cwd)).resolves.toMatchObject({ sleep: { phase: 'asleep' } });
  });

  it('keeps the pane_id of a worker whose pane is still alive after the cleanup: partial', async () => {
    writeConfig(baseConfig());
    state.liveness.set('%2', 'unknown');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers).toEqual([
      { name: 'worker-1', stopped: true, resumable: false },
      { name: 'worker-2', stopped: false, resumable: false },
    ]);
    const config = readConfigFile();
    expect(config.sleep?.phase).toBe('partial');
    expect(config.workers[1]!.pane_id).toBe('%2');
    expect(config.workers[1]).not.toHaveProperty('parked');
  });

  it('keeps the pane of a worker whose pane tree still has a running descendant: partial, and no pane is closed', async () => {
    writeConfig(baseConfig());
    // This test process is alive, so a descendant it names has not ended.
    state.survivors = [process.pid];

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers.map((worker) => worker.stopped)).toEqual([false, false]);
    expect(killed()).toEqual([]);
    const config = readConfigFile();
    expect(config.workers.map((worker) => worker.pane_id)).toEqual(['%1', '%2']);
    expect(config.workers.some((worker) => 'parked' in worker)).toBe(false);
  });

  it('keeps the pane_id when the provider is dead but the stop returned false: partial', async () => {
    writeConfig(baseConfig());
    state.cleanupReturns.set('worker-2', false);

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers[1]).toMatchObject({ name: 'worker-2', stopped: false });
    const config = readConfigFile();
    expect(config.workers[1]!.pane_id).toBe('%2');
    expect(config.workers[1]).not.toHaveProperty('parked');
  });

  it('keeps the pane_id when the provider state stays unknown after the stop', async () => {
    writeConfig(baseConfig());
    state.provider.set('worker-2', 'unknown');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(readConfigFile().workers[1]!.pane_id).toBe('%2');
  });

  it('keeps the pane_id of a worker whose launch identity is missing to prove its stop against: partial', async () => {
    writeConfig(baseConfig());
    dropLaunchIdentity('worker-2');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(readConfigFile().workers[1]!.pane_id).toBe('%2');
    expect(retireMock()).toHaveBeenCalledTimes(1);
  });

  it('keeps the pane_id when the container cannot be removed', async () => {
    writeConfig(baseConfig({ workers: [worker('worker-1', '%1'), worker('worker-2', '%2', {
      launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/bin/echo', args: [] },
    })] }));
    state.containerFails.add('worker-2');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(vi.mocked(removeWorkerContainer)).toHaveBeenCalled();
    expect(readConfigFile().workers[1]!.pane_id).toBe('%2');
  });

  it('keeps a parked worker whose earlier cleanup is pending out of the sleep: partial', async () => {
    writeConfig(baseConfig({ workers: [worker('worker-1', undefined, {
      parked: parkedRecord({ cleanup_pending: true, conversation: null }),
    }), worker('worker-2', '%2')] }));
    state.provider.set('worker-2', 'dead');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers[0]).toMatchObject({ name: 'worker-1', stopped: false });
    expect(readConfigFile().workers[0]!.parked).toMatchObject({ cleanup_pending: true });
  });

  it('parks a worker whose provider has already exited: its launch identity alone proves the stop', async () => {
    writeConfig(baseConfig());
    // No current launch pointer is written here: the stop reads the launch the worker recorded in expected.json, and the retirement
    // is stubbed. The real retirement of an exited provider has its own case below.
    expect(existsSync(absPath(cwd, TeamPaths.workerLaunchCurrent(teamName, 'worker-1')))).toBe(false);

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    expect(retireMock().mock.calls.map(([attempt]) => attempt.worker_name).sort()).toEqual(['worker-1', 'worker-2']);
    expect(readConfigFile().workers.map((w) => w.parked?.pane_id)).toEqual(['%1', '%2']);
  });

  it('retires the launch of a worker whose provider exited for real: its pointer goes and its cleanup is recorded', async () => {
    writeConfig(baseConfig());
    writeExitedLaunch('worker-1', '%1');
    state.realRetire.add('worker-1');
    const decision = absPath(cwd, TeamPaths.workerLaunchDecision(teamName, 'worker-1', attemptIdOf('worker-1')));

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    expect(readConfigFile().workers[0]!.parked).toMatchObject({ pane_id: '%1', reason: 'sleep' });
    expect(existsSync(absPath(cwd, TeamPaths.workerLaunchCurrent(teamName, 'worker-1')))).toBe(false);
    expect(existsSync(`${decision}.retired`)).toBe(true);
    expect(existsSync(`${decision}.retired.cleanup-complete`)).toBe(true);
    expect(killed()).toEqual(['%1', '%2']);
  });

  it('stops a worker that was never launched: no pane and no launch attempt, so the team sleeps', async () => {
    const neverLaunched = worker('worker-2', undefined);
    delete neverLaunched.launch_attempt_id;
    writeConfig(baseConfig({ workers: [worker('worker-1', '%1'), neverLaunched] }));

    const result = await sleep();

    expect(result).toEqual({
      outcome: 'asleep',
      workers: [
        { name: 'worker-1', stopped: true, resumable: false },
        { name: 'worker-2', stopped: true, resumable: false },
      ],
    });
    const config = readConfigFile();
    expect(config.sleep?.phase).toBe('asleep');
    expect(config.workers[1]).not.toHaveProperty('parked');
    expect(killed()).toEqual(['%1']);
    expect(retireMock().mock.calls.map(([attempt]) => attempt.worker_name)).toEqual(['worker-1']);
  });

  it('keeps a worker that has a launch attempt but no pane out of the stopped count: partial', async () => {
    writeConfig(baseConfig({ workers: [worker('worker-1', '%1'), worker('worker-2', undefined)] }));

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers[1]).toEqual({ name: 'worker-2', stopped: false, resumable: false });
    expect(readConfigFile().sleep?.phase).toBe('partial');
  });

  it('a second sleep parks a worker whose container removal failed the first time', async () => {
    writeConfig(baseConfig({ workers: [worker('worker-1', '%1'), worker('worker-2', '%2', { launch_descriptor: CONTAINER_LAUNCH })] }));
    state.containerFails.add('worker-2');
    await expect(sleep()).resolves.toMatchObject({ outcome: 'partial' });
    expect(readConfigFile().workers[1]!.pane_id).toBe('%2');

    state.containerFails.clear();
    const again = await sleep();

    expect(again).toEqual({
      outcome: 'asleep',
      workers: [
        { name: 'worker-1', stopped: true, resumable: false },
        { name: 'worker-2', stopped: true, resumable: false },
      ],
    });
    expect(readConfigFile().sleep?.phase).toBe('asleep');
    expect(readConfigFile().workers[1]!.parked).toMatchObject({ pane_id: '%2', reason: 'sleep' });
  });

  it('a second sleep parks the workers an interrupted sleep left with their panes', async () => {
    writeConfig(baseConfig());
    state.interruptFinalWrite = true;
    await expect(sleep()).rejects.toThrow('interrupted before the final write');
    expect(readConfigFile().workers.map((w) => w.pane_id)).toEqual(['%1', '%2']);
    // The sleep the interrupted run left has an owner that is gone, so the next sleep takes it over.
    writeFileSync(configPath(), JSON.stringify({ ...readConfigFile(), sleep: sleepState('stopping', { pid: DEAD_PID, process_started_at: 'linux:1' }) }));

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    expect(readConfigFile().workers.map((w) => w.parked?.pane_id)).toEqual(['%1', '%2']);
  });

  it('checkpoints a worker before its pane is stopped', async () => {
    writeConfig(baseConfig());

    await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });

    expect(state.events.indexOf('checkpoint:worker-1')).toBeGreaterThanOrEqual(0);
    expect(state.events.indexOf('checkpoint:worker-1')).toBeLessThan(state.events.indexOf('retire:worker-1'));
  });

  it('a failed checkpoint keeps the pane and sends no signal to it', async () => {
    writeConfig(baseConfig());
    state.checkpointFails.add('worker-1');

    const result = await sleep();

    expect(result.outcome).toBe('partial');
    expect(result.workers[0]).toEqual({ name: 'worker-1', stopped: false, resumable: false });
    expect(readConfigFile().workers[0]!.pane_id).toBe('%1');
    expect(killed()).toEqual(['%2']);
    expect(retireMock().mock.calls.map(([attempt]) => attempt.worker_name)).toEqual(['worker-2']);
  });

  it('keeps the conversation and the interruption of a parked worker that has a pane again', async () => {
    const kept = { provider: 'claude', session_id: 'kept-session', transcript_path: null };
    writeConfig(baseConfig({
      workers: [worker('worker-1', '%1', { parked: parkedRecord({ interrupted: true, conversation: kept }) }), worker('worker-2', '%2')],
    }));
    state.conversations.set('worker-1', { provider: 'claude', session_id: 'fresh-session', transcript_path: null });

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    expect(result.workers[0]).toEqual({ name: 'worker-1', stopped: true, resumable: true });
    expect(readConfigFile().workers[0]!.parked).toEqual({
      pane_id: '%1',
      reason: 'sleep',
      interrupted: true,
      parked_at: expect.any(String),
      conversation: kept,
    });
  });

  describe('a recovery or a scale in progress', () => {
    const identity = currentProcessStartIdentity()!;
    const recovery = (): TeamRecoveryAttempt => ({
      request_id: 'request-1',
      recovery_id: 'recovery-1',
      worker_name: 'worker-1',
      owner_epoch: 1,
      owner_nonce: 'owner-nonce',
      phase: 'active',
      state_revision: 1,
      created_at: parkedAt,
      updated_at: parkedAt,
    });
    const ownerEpoch = (pid: number, processStartedAt: string): TeamRuntimeOwnerEpoch => ({
      epoch: 1,
      nonce: 'owner-nonce',
      pid,
      process_started_at: processStartedAt,
      created_at: parkedAt,
    });

    it('refuses while the recovery has a live owner, and changes nothing', async () => {
      const config = baseConfig({ active_recovery: recovery(), runtime_owner_epoch: ownerEpoch(process.pid, identity) });
      writeConfig(config);

      await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason: 'team_mutation_busy', workers: [] });
      expect(readConfigFile()).toEqual(config);
      expect(killed()).toEqual([]);
      expect(retireMock()).not.toHaveBeenCalled();
    });

    it('goes ahead when the owner of the recovery is dead', async () => {
      writeConfig(baseConfig({ active_recovery: recovery(), runtime_owner_epoch: ownerEpoch(DEAD_PID, 'linux:1') }));

      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });
    });

    it.each<[string, Partial<TeamConfig>]>([
      ['a scale-down', {
        active_scale_down: {
          operation_id: 'scale-down-1',
          phase: 'draining',
          pid: process.pid,
          process_started_at: identity,
          workers: [],
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['an uncommitted scale-up', {
        active_scale_up: {
          operation_id: 'scale-up-1',
          phase: 'effects',
          pid: process.pid,
          process_started_at: identity,
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['a reserved scale-up', {
        active_scale_up: {
          operation_id: 'scale-up-1',
          phase: 'reserved',
          pid: process.pid,
          process_started_at: identity,
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['a scale-down in its effects', {
        active_scale_down: {
          operation_id: 'scale-down-1',
          phase: 'effects',
          pid: process.pid,
          process_started_at: identity,
          workers: [],
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
    ])('refuses while %s is in progress, and changes nothing', async (_label, extra) => {
      const config = baseConfig(extra);
      writeConfig(config);

      await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason: 'team_mutation_busy', workers: [] });
      expect(readConfigFile()).toEqual(config);
      expect(killed()).toEqual([]);
    });

    it.each<[string, Partial<TeamConfig>]>([
      ['a scale-down still draining', {
        active_scale_down: {
          operation_id: 'scale-down-1',
          phase: 'draining',
          pid: DEAD_PID,
          process_started_at: 'linux:1',
          workers: [],
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['a scale-up still reserved', {
        active_scale_up: {
          operation_id: 'scale-up-1',
          phase: 'reserved',
          pid: DEAD_PID,
          process_started_at: 'linux:1',
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['a scale-down in its effects', {
        active_scale_down: {
          operation_id: 'scale-down-1',
          phase: 'effects',
          pid: DEAD_PID,
          process_started_at: 'linux:1',
          workers: [],
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
      ['a scale-up in its effects', {
        active_scale_up: {
          operation_id: 'scale-up-1',
          phase: 'effects',
          pid: DEAD_PID,
          process_started_at: 'linux:1',
          state_revision: 1,
          created_at: parkedAt,
          updated_at: parkedAt,
        },
      }],
    ])('goes ahead over %s when its owner is dead', async (_label, extra) => {
      writeConfig(baseConfig(extra));

      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });
      expect(readConfigFile().sleep).toMatchObject({ phase: 'asleep' });
    });
  });

  it('refuses while a live owner is in the stopping phase, and changes nothing', async () => {
    const config = baseConfig({ sleep: sleepState('stopping', { pid: process.pid, process_started_at: currentProcessStartIdentity()! }) });
    writeConfig(config);

    const result = await sleep();

    expect(result).toEqual({ outcome: 'refused', reason: 'team_mutation_busy', workers: [] });
    expect(readConfigFile()).toEqual(config);
    expect(killed()).toEqual([]);
  });

  it('takes over the stopping phase of a dead owner and stops the workers', async () => {
    writeConfig(baseConfig({ sleep: sleepState('stopping', { pid: DEAD_PID, process_started_at: 'linux:1' }) }));

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    expect(readConfigFile().sleep).toMatchObject({ phase: 'asleep', owner: { pid: process.pid } });
  });

  it('refuses a team that is already asleep, and changes nothing', async () => {
    const config = baseConfig({ sleep: sleepState('asleep', { pid: DEAD_PID, process_started_at: 'linux:1' }) });
    writeConfig(config);

    await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason: 'already_asleep', workers: [] });
    expect(readConfigFile()).toEqual(config);
    expect(killed()).toEqual([]);
  });

  it.each<[string, Partial<TeamConfig> | 'missing', string]>([
    ['an instance mismatch', { instance_id: OTHER_INSTANCE }, 'instance_mismatch'],
    ['a team that is not active', { lifecycle_state: 'stopped' }, 'team_not_active'],
    ['a team that does not exist', 'missing', 'team_not_active'],
  ])('refuses %s without changing the config', async (_label, overrides, reason) => {
    if (overrides !== 'missing') writeConfig(baseConfig(overrides));
    const before = overrides === 'missing' ? undefined : readConfigFile();

    await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason, workers: [] });
    if (before) expect(readConfigFile()).toEqual(before);
    expect(killed()).toEqual([]);
  });

  it('refuses a team from an earlier boot, and changes nothing', async () => {
    const now = hostBootNow();
    const config = baseConfig({ host_boot: { ...now, boot_id: now.boot_id && 'earlier-boot', boot_time: now.boot_time - 100_000 } });
    writeConfig(config);

    await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason: 'earlier_boot', workers: [] });
    expect(readConfigFile()).toEqual(config);
  });

  describe('leader_gone', () => {
    /** The record this test process has as a team's leader. Throws when it cannot be read, so the cases fail on that reason. */
    const liveLeader = (): TeamLeaderProcess => {
      const leader = leaderProcessOf(process.pid);
      if (!leader) throw new Error('leaderProcessOf(process.pid) returned no record: the start identity of this test process is unreadable');
      return leader;
    };

    it('is refused while the leader is alive', async () => {
      const leader = liveLeader();
      const config = baseConfig({ leader_process: leader });
      writeConfig(config);

      const result = await sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-1', process: leader } });

      expect(result).toEqual({ outcome: 'refused', reason: 'leader_alive', workers: [] });
      expect(readConfigFile()).toEqual(config);
      expect(killed()).toEqual([]);
    });

    it('is refused when the leader session changed', async () => {
      const leader = liveLeader();
      const config = baseConfig({ leader_process: leader });
      writeConfig(config);

      await expect(sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-old', process: leader } }))
        .resolves.toEqual({ outcome: 'refused', reason: 'leader_changed', workers: [] });
      expect(readConfigFile()).toEqual(config);
    });

    it('is refused when the leader process is unknown', async () => {
      const config = baseConfig({ leader_process: liveLeader() });
      writeConfig(config);

      await expect(sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-1', process: undefined } }))
        .resolves.toEqual({ outcome: 'refused', reason: 'leader_unknown', workers: [] });
      expect(readConfigFile()).toEqual(config);
    });

    it('goes ahead once the leader is gone', async () => {
      // The same record as the live leader, under a pid that does not exist: its start identity is the one the team recorded.
      const deadLeader: TeamLeaderProcess = { ...liveLeader(), pid: DEAD_PID };
      writeConfig(baseConfig({ leader_process: deadLeader }));

      const result = await sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-1', process: deadLeader } });

      expect(result.outcome).toBe('asleep');
      expect(readConfigFile().sleep).toMatchObject({ phase: 'asleep', reason: 'leader_gone' });
    });
  });

  describe('confirmIdle', () => {
    it('refusing the idle check removes the sleep and sends no signal', async () => {
      writeConfig(baseConfig());
      const confirmIdle = vi.fn(async () => false);

      const result = await sleep({ confirmIdle });

      expect(result).toEqual({ outcome: 'refused', reason: 'not_idle', workers: [] });
      expect(confirmIdle).toHaveBeenCalledTimes(1);
      const config = readConfigFile();
      expect(config.sleep).toBeUndefined();
      expect(config.workers.map((w) => w.pane_id)).toEqual(['%1', '%2']);
      expect(retireMock()).not.toHaveBeenCalled();
      expect(killed()).toEqual([]);
    });

    it('a throwing idle check is refused as not idle', async () => {
      writeConfig(baseConfig());

      await expect(sleep({ confirmIdle: async () => { throw new Error('probe failed'); } }))
        .resolves.toEqual({ outcome: 'refused', reason: 'not_idle', workers: [] });
      expect(readConfigFile().sleep).toBeUndefined();
    });

    it('a refused idle check of a taken-over phase restores partial when a worker is already parked', async () => {
      writeConfig(baseConfig({
        workers: [worker('worker-1', undefined, { parked: parkedRecord() }), worker('worker-2', '%2')],
        sleep: sleepState('stopping', { pid: DEAD_PID, process_started_at: 'linux:1' }),
      }));

      await expect(sleep({ confirmIdle: async () => false }))
        .resolves.toEqual({ outcome: 'refused', reason: 'not_idle', workers: [] });
      const config = readConfigFile();
      expect(config.sleep?.phase).toBe('partial');
      expect(config.workers[0]!.parked).toMatchObject({ pane_id: '%9' });
      expect(config.workers[1]!.pane_id).toBe('%2');
    });

    it('an idle owner lets the sleep through', async () => {
      writeConfig(baseConfig());

      await expect(sleep({ confirmIdle: async () => true })).resolves.toMatchObject({ outcome: 'asleep' });
    });
  });

  it('keeps another writer\'s change when the final write loses a revision race', async () => {
    writeConfig(baseConfig());
    state.loseFinalRevision = true;

    const result = await sleep();

    expect(result.outcome).toBe('asleep');
    const config = readConfigFile();
    expect(config.next_task_id).toBe(42);
    expect(config.sleep?.phase).toBe('asleep');
    expect(config.workers.every((w) => w.parked !== undefined && w.pane_id === undefined)).toBe(true);
  });

  describe('the team_sleep event', () => {
    const sleepEvents = async () => (await readTeamEvents(teamName, cwd)).filter((event) => event.type === 'team_sleep');

    it('records one event for an asleep team', async () => {
      writeConfig(baseConfig());

      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });

      expect(await sleepEvents()).toEqual([expect.objectContaining({ type: 'team_sleep', worker: 'leader-fixed', reason: 'asleep:user' })]);
    });

    it('records one event for a partial sleep', async () => {
      writeConfig(baseConfig());
      state.liveness.set('%2', 'unknown');

      await expect(sleep()).resolves.toMatchObject({ outcome: 'partial' });

      expect(await sleepEvents()).toEqual([expect.objectContaining({ type: 'team_sleep', worker: 'leader-fixed', reason: 'partial:user' })]);
    });

    it('records nothing for a refused sleep', async () => {
      writeConfig(baseConfig());

      await expect(sleep({ instanceId: OTHER_INSTANCE })).resolves.toMatchObject({ outcome: 'refused' });

      expect(await sleepEvents()).toEqual([]);
    });

    it('keeps the asleep result when the event cannot be written', async () => {
      writeConfig(baseConfig());
      // A directory where the event log is a file: the append fails after the final write.
      mkdirSync(absPath(cwd, TeamPaths.events(teamName)), { recursive: true });

      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });
      expect(readConfigFile().sleep?.phase).toBe('asleep');
    });
  });

  describe('classifyAllDeadRecoveryEvidence after a sleep', () => {
    it('does not treat stopped-on-purpose workers as all dead', async () => {
      writeConfig(baseConfig());
      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });
      const config = readConfigFile();
      // The refresh reads the pane ids the config still holds: a sleeping team has none.
      const authoritativePaneIds = config.workers.flatMap((w) => (w.pane_id ? [w.pane_id] : []));
      const refresh = { allWorkerPaneIdsKnown: authoritativePaneIds.length === config.workers.length, authoritativePaneIds };
      // The monitor flags every worker of a sleeping team as stopped on purpose.
      const workers = config.workers.map((w) => ({
        name: w.name,
        alive: false,
        stoppedOnPurpose: sleepStopsWorkers(config) || w.parked !== undefined,
        liveness: 'dead',
        providerLiveness: 'dead',
      }));

      expect(classifyAllDeadRecoveryEvidence(refresh as never, workers as never, true)).toBe('clear');
    });

    it('is unknown without the pane ids of the workers', () => {
      const refresh = { allWorkerPaneIdsKnown: false, authoritativePaneIds: [] as string[] };
      const workers = [
        { name: 'worker-1', alive: false, liveness: 'dead', providerLiveness: 'dead' },
        { name: 'worker-2', alive: false, liveness: 'dead', providerLiveness: 'dead' },
      ];

      expect(classifyAllDeadRecoveryEvidence(refresh as never, workers as never, true)).toBe('unknown');
    });
  });
});

/** Panes killed by the owned-pane cleanup, sorted: the workers are stopped in parallel. */
function killed(): string[] {
  return [...state.killed].sort();
}

function retireMock() {
  return vi.mocked(retireAndCleanupCurrentWorkerLaunchAttempt);
}
