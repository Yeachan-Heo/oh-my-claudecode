import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readTeamConfig } from '../monitor.js';
import { hostBootNow } from '../host-boot.js';
import { classifyAllDeadRecoveryEvidence } from '../runtime-cli.js';
import { removeWorkerContainer } from '../model-contract.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { currentProcessStartIdentity, currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { sleepTeam } from '../team-sleep.js';
import type { TeamConfig, WorkerInfo, WorkerParked } from '../types.js';
import { retireAndCleanupCurrentWorkerLaunchAttempt } from '../worker-launch-ack.js';

const state = vi.hoisted(() => ({
  /** Pane liveness read by the owned-pane checks after the cleanup, keyed by pane id. */
  liveness: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  /** Provider state read after the cleanup, keyed by worker name. */
  provider: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  /** What the cleanup of a worker's launch returns, keyed by worker name; true when absent. */
  cleanupReturns: new Map<string, boolean>(),
  /** Workers with no current launch attempt. */
  noAttempt: new Set<string>(),
  /** Workers whose container removal fails. */
  containerFails: new Set<string>(),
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

vi.mock('../runtime-v2.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-v2.js')>()),
  // Ownership of a worker's pane comes from its config; the tmux identity check is not what these cases exercise.
  configuredPaneOwnership: (config: { tmux_session?: string }, worker: { pane_id?: string }) => worker.pane_id
    ? { provider: 'tmux', providerTarget: config.tmux_session, paneId: worker.pane_id, splitTarget: '', leaderPaneId: '', reservedPaneIds: [], source: 'adopted' }
    : null,
}));

vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
  loadCurrentWorkerLaunchAttempt: vi.fn(async (input: { workerName: string }) =>
    state.noAttempt.has(input.workerName) ? null : { workerName: input.workerName }),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (attempt: { workerName: string }, _reason: string, cleanup: () => Promise<boolean>) => {
    const cleaned = await cleanup();
    return cleaned && (state.cleanupReturns.get(attempt.workerName) ?? true);
  }),
  observeWorkerLaunchProvider: vi.fn(async (attempt: { workerName: string }) => state.provider.get(attempt.workerName) ?? 'unknown'),
}));

vi.mock('../worker-conversation.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-conversation.js')>()),
  resolveWorkerConversation: vi.fn(async (_config: unknown, worker: { name: string }) => state.conversations.get(worker.name) ?? null),
}));

vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime-checkpoint.js')>()),
  ensureRuntimeCheckpoints: vi.fn(async () => []),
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
const parkedAt = '2026-12-31T06:00:00.000Z';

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
    launch_attempt_id: `attempt-${name}`,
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

function writeConfig(config: TeamConfig): void {
  mkdirSync(join(configPath(), '..'), { recursive: true });
  writeFileSync(configPath(), JSON.stringify(config));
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
  state.noAttempt.clear();
  state.containerFails.clear();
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

  it('keeps the pane_id of a worker with no launch attempt to prove its stop against: partial', async () => {
    writeConfig(baseConfig());
    state.noAttempt.add('worker-2');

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
    const config = baseConfig({ host_boot: { ...now, boot_id: 'earlier-boot', boot_time: now.boot_time - 100_000 } });
    writeConfig(config);

    await expect(sleep()).resolves.toEqual({ outcome: 'refused', reason: 'earlier_boot', workers: [] });
    expect(readConfigFile()).toEqual(config);
  });

  describe('leader_gone', () => {
    const liveLeader = () => ({
      pid: process.pid,
      start_identity: currentStrictProcessStartIdentity()!,
      boot_id: null,
      pid_namespace: null,
    });

    it('is refused while the leader is alive', async () => {
      const config = baseConfig({ leader_process: liveLeader() });
      writeConfig(config);

      const result = await sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-1', process: liveLeader() } });

      expect(result).toEqual({ outcome: 'refused', reason: 'leader_alive', workers: [] });
      expect(readConfigFile()).toEqual(config);
      expect(killed()).toEqual([]);
    });

    it('is refused when the leader session changed', async () => {
      const config = baseConfig({ leader_process: liveLeader() });
      writeConfig(config);

      await expect(sleep({ reason: 'leader_gone', expectedLeader: { session_id: 'session-old', process: liveLeader() } }))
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
      const deadLeader = { pid: DEAD_PID, start_identity: 'linux:1', boot_id: null, pid_namespace: null };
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

  describe('classifyAllDeadRecoveryEvidence after a sleep', () => {
    it('does not treat stopped-on-purpose workers as all dead', async () => {
      writeConfig(baseConfig());
      await expect(sleep()).resolves.toMatchObject({ outcome: 'asleep' });
      const config = readConfigFile();
      const refresh = { allWorkerPaneIdsKnown: true, authoritativePaneIds: [] as string[] };
      // runtime-v2 flags every worker of a sleeping team as stopped on purpose.
      const workers = config.workers.map((w) => ({
        name: w.name,
        alive: false,
        stoppedOnPurpose: config.sleep !== undefined || w.parked !== undefined,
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
