import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ownerEpoch from '../team-owner-epoch.js';
import { absPath, TeamPaths, teamStateRoot } from '../state-paths.js';

const { publishOwnerEpoch, currentProcessStartIdentity } = ownerEpoch;
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const monitorMocks = vi.hoisted(() => ({
  readRevisionedTeamConfig: vi.fn(async (): Promise<LifecycleRead> => ({ config: { lifecycle_state: 'active' }, stateRevision: 1 })),
}));
const mergeMocks = vi.hoisted(() => ({
  registerWorker: vi.fn(async (_worker: string) => undefined),
  unregisterWorker: vi.fn(async (_worker: string) => undefined),
  drainAndStop: vi.fn(async () => ({ unmerged: [] as Array<{ workerName: string; reason: string }> })),
  setPaused: vi.fn(),
  startMergeOrchestrator: vi.fn(),
}));
const cadenceMocks = vi.hoisted(() => ({
  installCommitCadence: vi.fn(async (_context?: { workerName?: string }): Promise<{ method: 'hook' | 'fallback-poll' | 'none' }> => ({ method: 'hook' })),
  startFallbackPoller: vi.fn(() => ({ stop: vi.fn() })),
  uninstallCommitCadence: vi.fn(async () => undefined),
}));

const processMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: processMocks.spawn,
}));

vi.mock('../merge-orchestrator.js', () => ({
  startMergeOrchestrator: mergeMocks.startMergeOrchestrator,
  recoverFromRestart: vi.fn(async () => undefined),
}));
vi.mock('../worker-commit-cadence.js', () => ({
  installCommitCadence: cadenceMocks.installCommitCadence,
  startFallbackPoller: cadenceMocks.startFallbackPoller,
  uninstallCommitCadence: cadenceMocks.uninstallCommitCadence,
}));

vi.mock('../monitor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../monitor.js')>();
  return {
    ...actual,
    readRevisionedTeamConfig: monitorMocks.readRevisionedTeamConfig,
  };
});


import * as worktrees from '../git-worktree.js';
import {
  awaitAutoMergeServiceFlush,
  autoMergeServiceRetryDelayMs,
  decideAutoMergeService,
  describeAutoMergeService,
  handOffAutoMergeService,
  reconcileCommittedTeamServices,
  runAutoMergeServiceLoop,
  type AutoMergeServiceInput,
} from '../runtime-v2.js';
import type { TeamConfig, WorkerInfo } from '../types.js';

type LifecycleRead = { config: Partial<TeamConfig>; stateRevision: number };


const launch = (provider: 'codex' | 'gemini') => ({
  schema_version: 1 as const,
  provider,
  model: provider === 'codex' ? 'gpt-5-codex' : 'gemini-2.5-pro',
  binary: `/usr/bin/${provider}`,
  args: ['--model', provider === 'codex' ? 'gpt-5-codex' : 'gemini-2.5-pro'],
});

function config(overrides: Partial<TeamConfig> = {}): TeamConfig {
  const workers: WorkerInfo[] = [
    { name: 'worker-1', index: 1, role: 'executor', worker_cli: 'codex', assigned_tasks: [],
      worktree_path: '/repo/.omc/team/demo/worktrees/worker-1', launch_descriptor: launch('codex') },
    { name: 'worker-2', index: 2, role: 'executor', worker_cli: 'gemini', assigned_tasks: [],
      worktree_path: '/repo/.omc/team/demo/worktrees/worker-2', launch_descriptor: launch('gemini') },
  ];
  return {
    name: 'demo', worker_count: workers.length, workers, agent_type: 'claude', created_at: new Date().toISOString(),
    tmux_session: 'demo:0', leader_pane_id: null, hud_pane_id: null, resize_hook_name: null,
    resize_hook_target: null, worktree_mode: 'named',
    service_descriptor: { schema_version: 1, service_generation: 3, service_attempt_id: '3:owner',
      auto_merge_enabled: true, workspace_root: '/repo', leader_branch: 'main', cadence_policy: 'worker-auto-commit-v1' },
    ...overrides,
  } as TeamConfig;
}


type ServiceDescriptor = NonNullable<TeamConfig['service_descriptor']>;

describe('auto-merge service lifecycle', () => {
  const dirs: string[] = [];
  const workdir = (teamName: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-ams-')));
    dirs.push(dir);
    // The team state root is the repository's .omc; outside a repository it falls back to the home state root.
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
    mkdirSync(join(dir, '.omc', 'state', 'team', teamName), { recursive: true });
    return dir;
  };
  const statusPath = (dir: string, teamName: string): string =>
    join(dir, '.omc', 'state', 'team', teamName, 'auto-merge-service.json');
  const writeStatus = (dir: string, teamName: string, status: Record<string, unknown>): void =>
    writeFileSync(statusPath(dir, teamName), JSON.stringify(status));
  const descriptor = (dir: string, overrides: Partial<ServiceDescriptor> = {}): ServiceDescriptor => ({
    schema_version: 1,
    service_generation: 3,
    service_attempt_id: '3:owner',
    auto_merge_enabled: true,
    workspace_root: dir,
    leader_branch: 'main',
    cadence_policy: 'worker-auto-commit-v1',
    ...overrides,
  });
  const lifecycleConfig = (teamName: string, dir: string, overrides: Partial<TeamConfig> = {}): TeamConfig =>
    config({ name: teamName, instance_id: 'instance-a', service_descriptor: descriptor(dir), ...overrides });
  const inputFor = (teamName: string, dir: string, generation = 3, attemptId = '3:owner'): AutoMergeServiceInput => ({
    teamName,
    cwd: dir,
    instanceId: 'instance-a',
    workspaceRoot: dir,
    serviceGeneration: generation,
    serviceAttemptId: attemptId,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    monitorMocks.readRevisionedTeamConfig.mockReset();
    // The reconcile reads the team to confirm it is still active.
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: config({ instance_id: 'instance-a', service_descriptor: descriptor('/unused') }),
      stateRevision: 1,
    });
    mergeMocks.startMergeOrchestrator.mockResolvedValue({
      registerWorker: mergeMocks.registerWorker,
      unregisterWorker: mergeMocks.unregisterWorker,
      drainAndStop: mergeMocks.drainAndStop,
      setPaused: mergeMocks.setPaused,
    });
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('decides from the durable state: closed ends it, shutting_down waits for the drain request, another owner supersedes', () => {
    const dir = workdir('decide');
    const input = inputFor('decide', dir);
    expect(decideAutoMergeService(lifecycleConfig('decide', dir), input, false)).toBe('active');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, { lifecycle_state: 'shutting_down' }), input, false))
      .toBe('active');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, { lifecycle_state: 'shutting_down' }), input, true))
      .toBe('closing');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, { lifecycle_state: 'stopped' }), input, false))
      .toBe('closing');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, {
      lifecycle_state: 'stopped',
      service_descriptor: descriptor(dir, { service_generation: 4, service_attempt_id: '4:owner' }),
    }), input, false)).toBe('superseded');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, {
      service_descriptor: descriptor(dir, { service_attempt_id: '3:other' }),
    }), input, false)).toBe('superseded');
    expect(decideAutoMergeService(lifecycleConfig('decide', dir, { instance_id: 'instance-b' }), input, false))
      .toBe('superseded');
  });

  it('backs retries off from the poll interval and stops at 30 s', () => {
    expect(autoMergeServiceRetryDelayMs(1000, 1)).toBe(2000);
    expect(autoMergeServiceRetryDelayMs(1000, 3)).toBe(8000);
    expect(autoMergeServiceRetryDelayMs(1000, 10)).toBe(30000);
  });

  it('keeps the service through transient state read errors, backs off, and logs the reason once', async () => {
    const dir = workdir('torn');
    await reconcileCommittedTeamServices(lifecycleConfig('torn', dir), dir);
    const tornRead = new SyntaxError('Unexpected end of JSON input');
    monitorMocks.readRevisionedTeamConfig
      .mockRejectedValueOnce(tornRead)
      .mockRejectedValueOnce(tornRead)
      .mockResolvedValueOnce({ config: lifecycleConfig('torn', dir, { lifecycle_state: 'stopped' }), stateRevision: 2 });
    const sleeps: number[] = [];
    // The chunks are kept in a plain array: mockRestore may clear a spy's recorded calls.
    const stderrChunks: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      await runAutoMergeServiceLoop(inputFor('torn', dir), {
        pollIntervalMs: 1000,
        sleep: async (ms) => { sleeps.push(ms); },
      });
    } finally {
      stderr.mockRestore();
    }
    expect(sleeps).toEqual([2000, 4000]);
    expect(stderrChunks.filter((chunk) => chunk.includes('state read failed'))).toHaveLength(1);
    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
  });

  it('keeps writes fenced while reporting an unreadable ownership check as unknown', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'service-ownership-unknown-'));
    const name = 'unknown-owner';
    const workerName = 'worker-1';
    const branch = worktrees.getBranchName(name, workerName);
    execFileSync('git', ['init', '-q', cwd]);
    const workspace = join(cwd, 'pkg');
    mkdirSync(workspace);
    const path = worktrees.getWorktreePath(workspace, name, workerName);
    const registered = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch').mockReturnValue(branch);
    try {
      const owner = publishOwnerEpoch(cwd, name, 1);
      const team = config({
        name, lifecycle_state: 'active', runtime_owner_epoch: owner,
        worker_count: 1, workers: [{ ...config().workers[0], worktree_created: true, worktree_branch: branch, worktree_path: path }],
      });
      team.leader_cwd = workspace;
      team.service_descriptor!.workspace_root = workspace;
      const configPath = absPath(cwd, TeamPaths.config(name));
      writeFileSync(configPath, JSON.stringify(team));
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');
      const options = mergeMocks.startMergeOrchestrator.mock.calls[0]![0];
      const guard = options.ownsService;
      const status = options.checkServiceOwnership;
      expect(status()).toBe('owned');
      expect(guard()).toBe(true);

      writeFileSync(configPath, '{"name":');
      expect(status()).toBe('unknown');
      expect(guard()).toBe(false);
      writeFileSync(configPath, JSON.stringify(team));
      expect(status()).toBe('owned');

      const epochPath = absPath(cwd, TeamPaths.ownerEpoch(name, 1));
      const epochBytes = readFileSync(epochPath, 'utf-8');
      writeFileSync(epochPath, '{');
      expect(status()).toBe('unknown');
      expect(guard()).toBe(false);
      writeFileSync(epochPath, epochBytes);
      expect(status()).toBe('owned');

      writeFileSync(configPath, JSON.stringify({ ...team, service_descriptor: { ...team.service_descriptor, service_attempt_id: 'new' } }));
      expect(status()).toBe('lost');
      expect(guard()).toBe(false);
    } finally {
      registered.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps polling for a committed scale receipt across a malformed owner-fence read', async () => {
    const cwd = workdir('scale-receipt-fence');
    const name = 'scale-receipt-fence';
    const owner = publishOwnerEpoch(cwd, name, 1, { pid: process.ppid });
    const team = lifecycleConfig(name, cwd, {
      runtime_owner_epoch: owner,
      active_scale_up: {
        operation_id: 'op-1', phase: 'committed', pid: process.pid,
        process_started_at: currentProcessStartIdentity() ?? 'linux:1', state_revision: 1,
        instance_id: 'instance-a', created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({ config: team, stateRevision: 1 });
    const receipt = JSON.stringify(['instance-a', 'op-1', owner.epoch, owner.nonce,
      team.service_descriptor!.service_generation, team.service_descriptor!.service_attempt_id]);
    const receiptPath = join(teamStateRoot(cwd, name), 'scale-up-services.json');
    mkdirSync(join(receiptPath, '..'), { recursive: true });
    writeFileSync(receiptPath, receipt);
    const check = vi.spyOn(ownerEpoch, 'checkOwnerFence')
      .mockImplementationOnce(() => ({ ok: false, reason: 'malformed' }));
    const started = Date.now();
    try {
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');
      expect(check).toHaveBeenCalled();
      expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    } finally {
      check.mockRestore();
    }
  });

  it('keeps a working team handled: it reconciles the team and keeps polling', async () => {
    const dir = workdir('working');
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({ config: lifecycleConfig('working', dir), stateRevision: 1 });
    let polls = 0;
    await expect(runAutoMergeServiceLoop(inputFor('working', dir), {
      pollIntervalMs: 1000,
      sleep: async () => {
        polls += 1;
        if (polls === 2) throw new Error('polled');
      },
    })).rejects.toThrow('polled');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.drainAndStop).not.toHaveBeenCalled();
  });

  it('a shutdown in progress does not end the service until it asks for the drain', async () => {
    const dir = workdir('shutting');
    await reconcileCommittedTeamServices(lifecycleConfig('shutting', dir), dir);
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: lifecycleConfig('shutting', dir, { lifecycle_state: 'shutting_down' }),
      stateRevision: 2,
    });
    let polls = 0;
    await runAutoMergeServiceLoop(inputFor('shutting', dir), {
      pollIntervalMs: 1000,
      sleep: async () => {
        polls += 1;
        // The shutdown asks for the flush on the third poll.
        if (polls === 3) {
          writeStatus(dir, 'shutting', { pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'drain_requested', unmerged: [] });
        }
      },
    });
    expect(polls).toBe(3);
    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
  });

  it('a superseded owner exits without draining and does not overwrite the receipt of the newer generation', async () => {
    const dir = workdir('superseded');
    await reconcileCommittedTeamServices(lifecycleConfig('superseded', dir), dir);
    writeStatus(dir, 'superseded', { pid: 1, serviceGeneration: 4, serviceAttemptId: '4:owner', state: 'ready', unmerged: [] });
    monitorMocks.readRevisionedTeamConfig.mockResolvedValueOnce({
      config: lifecycleConfig('superseded', dir, {
        lifecycle_state: 'stopped',
        service_descriptor: descriptor(dir, { service_generation: 4, service_attempt_id: '4:owner' }),
      }),
      stateRevision: 2,
    });
    await runAutoMergeServiceLoop(inputFor('superseded', dir), {
      pollIntervalMs: 1000,
      sleep: async () => { throw new Error('a superseded owner must not poll again'); },
    });
    expect(mergeMocks.drainAndStop).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, '.omc', 'state', 'team', 'superseded', 'auto-merge-service-superseded.jsonl'), 'utf-8'))
      .toContain('"type":"auto_merge_service_superseded"');
    expect(JSON.parse(readFileSync(statusPath(dir, 'superseded'), 'utf-8'))).toMatchObject({ serviceGeneration: 4, state: 'ready' });
  });

  it('a closed team is drained and its receipt names the unmerged work', async () => {
    const dir = workdir('closing');
    await reconcileCommittedTeamServices(lifecycleConfig('closing', dir), dir);
    mergeMocks.drainAndStop.mockResolvedValueOnce({ unmerged: [{ workerName: 'worker-2', reason: 'drain-timeout' }] });
    monitorMocks.readRevisionedTeamConfig.mockResolvedValueOnce({
      config: lifecycleConfig('closing', dir, { lifecycle_state: 'stopped' }),
      stateRevision: 2,
    });
    await runAutoMergeServiceLoop(inputFor('closing', dir), { pollIntervalMs: 1000, sleep: async () => undefined });
    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(statusPath(dir, 'closing'), 'utf-8'))).toMatchObject({
      state: 'drained',
      serviceGeneration: 3,
      unmerged: [{ workerName: 'worker-2', reason: 'drain-timeout' }],
    });
  });

  it('the shutdown wait ignores another generation receipt and returns only for its own drained receipt', async () => {
    const dir = workdir('race');
    const desc = descriptor(dir);
    writeStatus(dir, 'race', { pid: process.pid, serviceGeneration: 2, serviceAttemptId: '2:owner', state: 'drained', unmerged: [] });
    await expect(awaitAutoMergeServiceFlush('race', dir, desc, { timeoutMs: 50, pollMs: 5 }))
      .resolves.toEqual({ state: 'not_running' });

    writeStatus(dir, 'race', { pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'drain_requested', unmerged: [] });
    let receiptWritten = false;
    const receiptTimer = setTimeout(() => {
      receiptWritten = true;
      writeStatus(dir, 'race', {
        pid: process.pid,
        serviceGeneration: 3,
        serviceAttemptId: '3:owner',
        state: 'drained',
        unmerged: [{ workerName: 'worker-1', reason: 'drain-timeout' }],
      });
    }, 100);
    const flush = await awaitAutoMergeServiceFlush('race', dir, desc, { timeoutMs: 5000, pollMs: 10 });
    clearTimeout(receiptTimer);
    expect(receiptWritten).toBe(true);
    expect(flush).toEqual({ state: 'drained', unmerged: [{ workerName: 'worker-1', reason: 'drain-timeout' }] });
  });

  it('the shutdown wait gives up after its bound, and a dead service ends it at once', async () => {
    const dir = workdir('timeout');
    const desc = descriptor(dir);
    writeStatus(dir, 'timeout', { pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'drain_requested', unmerged: [] });
    await expect(awaitAutoMergeServiceFlush('timeout', dir, desc, { timeoutMs: 30, pollMs: 5 }))
      .resolves.toEqual({ state: 'timeout' });

    writeStatus(dir, 'timeout', { pid: 2147483646, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'ready', unmerged: [] });
    await expect(awaitAutoMergeServiceFlush('timeout', dir, desc, { timeoutMs: 5000, pollMs: 5 }))
      .resolves.toEqual({ state: 'not_running' });
    expect(describeAutoMergeService('timeout', dir)).toContain('service not running');
  });

  it('hands the service to a detached owner and returns control once it reports ready', async () => {
    const dir = workdir('handoff');
    const child = Object.assign(new EventEmitter(), { pid: process.pid, unref: vi.fn() });
    // The detached owner reports ready after the launcher has written its starting status.
    processMocks.spawn.mockImplementationOnce(() => {
      setTimeout(() => writeStatus(dir, 'handoff', { pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'ready', unmerged: [] }), 20);
      return child;
    });

    // The local service of this generation must exist before the hand-off, as it does after a launch.
    // Reconcile first: it reads the team too, and the one-shot read below is for the hand-off.
    await reconcileCommittedTeamServices(lifecycleConfig('handoff', dir), dir);
    monitorMocks.readRevisionedTeamConfig.mockResolvedValueOnce({ config: lifecycleConfig('handoff', dir), stateRevision: 1 });
    await handOffAutoMergeService('handoff', dir, 'instance-a');

    expect(child.unref).toHaveBeenCalledTimes(1);
    const [, , options] = processMocks.spawn.mock.calls[0] as [string, string[], { detached: boolean; env: Record<string, string> }];
    expect(options.detached).toBe(true);
    expect(JSON.parse(options.env.OMC_AUTO_MERGE_SERVICE_INPUT as string)).toMatchObject({
      teamName: 'handoff',
      serviceGeneration: 3,
      serviceAttemptId: '3:owner',
    });
    expect(describeAutoMergeService('handoff', dir)).toMatch(/ready \(generation 3, pid \d+\)/);
  });

  it('an unreadable state ends the service without merging once it has lasted the limit', async () => {
    const dir = workdir('stall');
    monitorMocks.readRevisionedTeamConfig.mockRejectedValue(new SyntaxError('Unexpected end of JSON input'));
    let clock = 0;
    await runAutoMergeServiceLoop(inputFor('stall', dir), {
      pollIntervalMs: 1000,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(mergeMocks.drainAndStop).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(statusPath(dir, 'stall'), 'utf-8'))).toMatchObject({ state: 'ended' });
  });

  it('unregisters a worker removed from the config once, and does not reconcile again while the list is unchanged', async () => {
    const dir = workdir('shrink');
    const full = lifecycleConfig('shrink', dir);
    const shrunk = lifecycleConfig('shrink', dir, { workers: [full.workers[0]!], worker_count: 1 });
    let current = full;
    // The loop and each reconcile read the same mock, so the reads per poll show whether a reconcile ran.
    monitorMocks.readRevisionedTeamConfig.mockImplementation(async () => ({ config: current, stateRevision: 1 }));
    const readsAtPoll: number[] = [];
    await expect(runAutoMergeServiceLoop(inputFor('shrink', dir), {
      pollIntervalMs: 1000,
      sleep: async () => {
        readsAtPoll.push(monitorMocks.readRevisionedTeamConfig.mock.calls.length);
        // worker-2 leaves the config after the first poll; the list then stays the same.
        if (readsAtPoll.length === 1) current = shrunk;
        if (readsAtPoll.length === 4) throw new Error('polled');
      },
    })).rejects.toThrow('polled');

    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
    expect(mergeMocks.unregisterWorker.mock.calls).toEqual([['worker-2']]);
    // The poll that sees the removal reconciles: its reads include the reconcile's own read of the lifecycle.
    expect(readsAtPoll[1]! - readsAtPoll[0]!).toBeGreaterThan(1);
    // The polls after it, with the same list, read the state only.
    expect(readsAtPoll[2]! - readsAtPoll[1]!).toBe(1);
    expect(readsAtPoll[3]! - readsAtPoll[2]!).toBe(1);
  });
});
