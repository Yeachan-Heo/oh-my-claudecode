import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { currentProcessStartIdentity } from '../team-owner-epoch.js';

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

type TeamLifecycleState = NonNullable<TeamConfig['lifecycle_state']>;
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

describe('runtime-v2 committed service reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: { lifecycle_state: 'active' },
      stateRevision: 1,
    } satisfies LifecycleRead);
    mergeMocks.startMergeOrchestrator.mockResolvedValue({
      registerWorker: mergeMocks.registerWorker,
      unregisterWorker: mergeMocks.unregisterWorker,
      drainAndStop: mergeMocks.drainAndStop,
      setPaused: mergeMocks.setPaused,
    });
  });

  it('fails closed when service metadata is absent', async () => {
    await expect(reconcileCommittedTeamServices(config({ service_descriptor: undefined }), '/repo'))
      .resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
  });

  it('accepts an explicit disabled descriptor without service effects', async () => {
    await expect(reconcileCommittedTeamServices(config({
      service_descriptor: { schema_version: 1, service_generation: 1, service_attempt_id: '1:owner',
        auto_merge_enabled: false, workspace_root: '/repo', cadence_policy: 'disabled' },
    }), '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
    expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
  });

  it('reconstructs every committed worker using persisted providers and service identity', async () => {
    await expect(reconcileCommittedTeamServices(config(), '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledWith(expect.objectContaining({
      serviceGeneration: 3, serviceAttemptId: '3:owner', leaderBranch: 'main', repoRoot: '/repo',
    }));
    expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      workerName: 'worker-1', agentType: 'codex', serviceGeneration: 3, attemptId: '3:owner',
    }));
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      workerName: 'worker-2', agentType: 'gemini', serviceGeneration: 3, attemptId: '3:owner',
    }));
  });

  it('does not duplicate exact-generation worker services on repeated reconciliation', async () => {
    const enabled = config({ name: 'demo-idempotent' });
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('synced');
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.registerWorker).toHaveBeenCalledTimes(2);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledTimes(2);
    expect(cadenceMocks.startFallbackPoller).not.toHaveBeenCalled();
  });

  it('installs newly authoritative same-generation workers after reconciling the prior exact set', async () => {
    const oneWorker = config({ name: 'demo-same-generation-expand', worker_count: 1,
      workers: [config().workers[0]!] });
    const expanded = config({ name: 'demo-same-generation-expand' });

    await expect(reconcileCommittedTeamServices(oneWorker, '/repo')).resolves.toBe('synced');
    await expect(reconcileCommittedTeamServices(expanded, '/repo')).resolves.toBe('synced');
    await expect(reconcileCommittedTeamServices(expanded, '/repo')).resolves.toBe('synced');

    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
    expect(cadenceMocks.installCommitCadence.mock.calls.map(([context]) => context!.workerName))
      .toEqual(['worker-1', 'worker-2']);
  });

  it('retains an incomplete expansion for retry after cadence installation fails', async () => {
    const oneWorker = config({ name: 'demo-same-generation-install-retry', worker_count: 1,
      workers: [config().workers[0]!] });
    const expanded = config({ name: 'demo-same-generation-install-retry' });

    await expect(reconcileCommittedTeamServices(oneWorker, '/repo')).resolves.toBe('synced');
    cadenceMocks.installCommitCadence.mockRejectedValueOnce(new Error('cadence settings unavailable'));
    await expect(reconcileCommittedTeamServices(expanded, '/repo')).resolves.toBe('repair_required');
    await expect(reconcileCommittedTeamServices(expanded, '/repo')).resolves.toBe('synced');

    expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
    expect(cadenceMocks.installCommitCadence.mock.calls.map(([context]) => context!.workerName))
      .toEqual(['worker-1', 'worker-2', 'worker-2']);
  });

  it('removes stale same-generation services after scale-down and retries retained teardown', async () => {
    const enabled = config({ name: 'demo-scale-down-convergence' });
    const stalePoller = { stop: vi.fn() };
    cadenceMocks.installCommitCadence.mockImplementation(async (context?: { workerName?: string }) => (
      context?.workerName === 'worker-2' ? { method: 'fallback-poll' as const } : { method: 'hook' as const }
    ));
    cadenceMocks.startFallbackPoller.mockReturnValue(stalePoller);
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('synced');

    const scaledDown = config({ name: 'demo-scale-down-convergence', worker_count: 1,
      workers: [enabled.workers[0]!] });
    cadenceMocks.uninstallCommitCadence.mockRejectedValueOnce(new Error('cadence hook busy'));
    await expect(reconcileCommittedTeamServices(scaledDown, '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.unregisterWorker).toHaveBeenCalledWith('worker-2');
    expect(stalePoller.stop).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledWith(expect.objectContaining({ workerName: 'worker-2' }));

    await expect(reconcileCommittedTeamServices(scaledDown, '/repo')).resolves.toBe('synced');
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledTimes(2);
    await expect(reconcileCommittedTeamServices(scaledDown, '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
    expect(mergeMocks.registerWorker).toHaveBeenCalledTimes(2);
    expect(mergeMocks.unregisterWorker).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledTimes(2);
  });

  it('does not repair services while a durable non-committed scale-up fence is active', async () => {
    const scaling = config({ name: 'demo-scale-up-fence' });
    // The owner is this process, so the fence is live and blocks.
    scaling.active_scale_up = {
      operation_id: 'scale-up-1', phase: 'effects', pid: process.pid,
      process_started_at: currentProcessStartIdentity() ?? 'unavailable', state_revision: 2,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    await expect(reconcileCommittedTeamServices(scaling, '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
    expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
  });

  it.each(['reserved', 'effects'] as const)('repairs services while a scale-up fence in phase %s belongs to a dead owner', async (phase) => {
    // A pid that does not exist, with a start identity of this platform's shape: isProcessIdentityDead() reads it as a dead owner.
    const deadStart = process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : process.platform === 'win32' ? 'win32:424242' : 'linux:424242';
    const scaling = config({ name: `demo-dead-scale-up-${phase}` });
    scaling.active_scale_up = {
      operation_id: `scale-up-${phase}-dead`, phase, pid: 999999,
      process_started_at: deadStart, state_revision: 2,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    await expect(reconcileCommittedTeamServices(scaling, '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalled();
  });

  it('repairs services while only a committed scale-up fence remains', async () => {
    const scaling = config({ name: 'demo-committed-scale-up-fence' });
    scaling.active_scale_up = {
      operation_id: 'scale-up-committed', phase: 'committed', pid: 1234,
      process_started_at: 'linux:123', state_revision: scaling.state_revision ?? 1,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    await expect(reconcileCommittedTeamServices(scaling, '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalled();
  });

  it('reports repair_required when any committed worker metadata is incomplete', async () => {
    const broken = config();
    broken.workers[1] = { ...broken.workers[1]!, launch_descriptor: undefined };
    await expect(reconcileCommittedTeamServices(broken, '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
  });
  it('drains stale enabled local services before reporting disabled state synced', async () => {
    const enabled = config({ name: 'demo-disable-transition' });
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('synced');
    mergeMocks.drainAndStop.mockClear();

    const disabled = config({ name: 'demo-disable-transition',
      service_descriptor: { schema_version: 1, service_generation: 4, service_attempt_id: '4:owner',
        auto_merge_enabled: false, workspace_root: '/repo', cadence_policy: 'disabled' } });
    await expect(reconcileCommittedTeamServices(disabled, '/repo')).resolves.toBe('synced');
    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalled();
  });

  it('reports repair_required when disabled transition cannot uninstall cadence', async () => {
    const enabled = config({ name: 'demo-disable-failure' });
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('synced');
    cadenceMocks.uninstallCommitCadence
      .mockRejectedValueOnce(new Error('hook busy 1'))
      .mockRejectedValueOnce(new Error('hook busy 2'))
      .mockRejectedValueOnce(new Error('hook still busy 1'))
      .mockRejectedValueOnce(new Error('hook still busy 2'));
    const disabled = config({ name: 'demo-disable-failure',
      service_descriptor: { schema_version: 1, service_generation: 4, service_attempt_id: '4:owner',
        auto_merge_enabled: false, workspace_root: '/repo', cadence_policy: 'disabled' } });
    await expect(reconcileCommittedTeamServices(disabled, '/repo')).resolves.toBe('repair_required');
    await expect(reconcileCommittedTeamServices(disabled, '/repo')).resolves.toBe('repair_required');
    await expect(reconcileCommittedTeamServices(disabled, '/repo')).resolves.toBe('synced');
  });


  it('aborts service side effects when authoritative lifecycle is no longer active', async () => {
    // Stale snapshot is still "active", but re-read sees shutting_down before orchestrator start.
    monitorMocks.readRevisionedTeamConfig
      .mockResolvedValueOnce({ config: { lifecycle_state: 'active' }, stateRevision: 1 })
      .mockResolvedValue({ config: { lifecycle_state: 'shutting_down' satisfies TeamLifecycleState }, stateRevision: 2 });

    const enabled = config({ name: 'demo-lifecycle-race', lifecycle_state: 'active' });
    await expect(reconcileCommittedTeamServices(enabled, '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
    expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
  });

  it('aborts cadence install when lifecycle flips after orchestrator already exists', async () => {
    // First call: active throughout → synced (orchestrator created)
    await expect(reconcileCommittedTeamServices(config({ name: 'demo-lifecycle-mid' }), '/repo')).resolves.toBe('synced');
    expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);

    // Second call: lifecycle becomes shutting_down before new cadence install for expanded workers
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: { lifecycle_state: 'shutting_down' satisfies TeamLifecycleState },
      stateRevision: 9,
    } satisfies LifecycleRead);
    const expanded = config({
      name: 'demo-lifecycle-mid',
      worker_count: 3,
      workers: [
        ...config().workers,
        { name: 'worker-3', index: 3, role: 'executor', worker_cli: 'codex', assigned_tasks: [],
          worktree_path: '/repo/.omc/team/demo/worktrees/worker-3', launch_descriptor: launch('codex') },
      ],
      service_descriptor: {
        schema_version: 1, service_generation: 3, service_attempt_id: '3:owner',
        auto_merge_enabled: true, workspace_root: '/repo', leader_branch: 'main', cadence_policy: 'worker-auto-commit-v1',
      },
    });
    const cadenceCallsBefore = cadenceMocks.installCommitCadence.mock.calls.length;
    await expect(reconcileCommittedTeamServices(expanded, '/repo')).resolves.toBe('repair_required');
    // No additional cadence installs after lifecycle flipped
    expect(cadenceMocks.installCommitCadence.mock.calls.length).toBe(cadenceCallsBefore);
  });

  it('aborts service side effects when the authoritative config belongs to a replacement incarnation', async () => {
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: { lifecycle_state: 'active', instance_id: '22222222-2222-4222-8222-222222222222' },
      stateRevision: 2,
    } satisfies LifecycleRead);

    const stale = config({ name: 'demo-incarnation', instance_id: '11111111-1111-4111-8111-111111111111' });
    await expect(reconcileCommittedTeamServices(stale, '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
    expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
  });

  it('aborts service side effects when the authoritative service generation has moved on', async () => {
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: {
        lifecycle_state: 'active',
        service_descriptor: { ...config().service_descriptor!, service_generation: 4, service_attempt_id: '4:owner' },
      },
      stateRevision: 2,
    } satisfies LifecycleRead);

    await expect(reconcileCommittedTeamServices(config({ name: 'demo-generation' }), '/repo')).resolves.toBe('repair_required');
    expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
  });

  it('reports repair_required when cadence ownership refuses the install instead of reporting synced', async () => {
    cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'none' });

    await expect(reconcileCommittedTeamServices(config({ name: 'demo-cadence-none' }), '/repo')).resolves.toBe('repair_required');
    expect(cadenceMocks.startFallbackPoller).not.toHaveBeenCalled();
  });


});
