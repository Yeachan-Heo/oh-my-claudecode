import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  describeAutoMergeService,
  reconcileCommittedTeamServices,
  resumeTeamCadenceAfterHandOff,
  runAutoMergeServiceLoop,
  stopTeamCadenceForHandOff,
  type AutoMergeServiceInput,
  type AutoMergeServiceStatus,
} from '../runtime-v2.js';
import type { TeamConfig, WorkerInfo } from '../types.js';

type LifecycleRead = { config: Partial<TeamConfig>; stateRevision: number };
type ServiceDescriptor = NonNullable<TeamConfig['service_descriptor']>;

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

/** A pid that cannot be a live process: the superseded owner of an earlier generation. */
const DEAD_PID = 2147483646;

describe('merge service after a recovery owner takes it over', () => {
  const dirs: string[] = [];
  const workdir = (teamName: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'omc-rms-')));
    dirs.push(dir);
    // The team state root is the repository's .omc; outside a repository it falls back to the home state root.
    execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
    mkdirSync(join(dir, '.omc', 'state', 'team', teamName), { recursive: true });
    return dir;
  };
  const statusPath = (dir: string, teamName: string): string =>
    join(dir, '.omc', 'state', 'team', teamName, 'auto-merge-service.json');
  const writeStatus = (dir: string, teamName: string, status: AutoMergeServiceStatus): void =>
    writeFileSync(statusPath(dir, teamName), JSON.stringify(status));
  const readStatus = (dir: string, teamName: string): AutoMergeServiceStatus =>
    JSON.parse(readFileSync(statusPath(dir, teamName), 'utf-8')) as AutoMergeServiceStatus;
  const descriptor = (dir: string): ServiceDescriptor => ({
    schema_version: 1,
    service_generation: 3,
    service_attempt_id: '3:owner',
    auto_merge_enabled: true,
    workspace_root: dir,
    leader_branch: 'main',
    cadence_policy: 'worker-auto-commit-v1',
  });
  const teamConfig = (teamName: string, dir: string, overrides: Partial<TeamConfig> = {}): TeamConfig =>
    config({ name: teamName, instance_id: 'instance-a', service_descriptor: descriptor(dir), ...overrides });
  const waitFor = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('condition not reached in time');
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks keeps implementations, so each test starts from the plain cadence and drain.
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'hook' });
    cadenceMocks.startFallbackPoller.mockImplementation(() => ({ stop: vi.fn(async () => undefined) }));
    cadenceMocks.uninstallCommitCadence.mockResolvedValue(undefined);
    mergeMocks.drainAndStop.mockResolvedValue({ unmerged: [] });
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

  it('publishes ready under this live pid after the recovery, and the shutdown waits for the drain receipt', async () => {
    const dir = workdir('recovered');
    writeStatus(dir, 'recovered', {
      pid: DEAD_PID, serviceGeneration: 2, serviceAttemptId: '2:owner', state: 'ready', unmerged: [],
    });

    // The recovery owner syncs the team under the new generation.
    await expect(reconcileCommittedTeamServices(teamConfig('recovered', dir), dir)).resolves.toBe('synced');
    expect(readStatus(dir, 'recovered')).toMatchObject({
      pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner',
    });
    await waitFor(() => readStatus(dir, 'recovered').state === 'ready');
    expect(readStatus(dir, 'recovered')).toMatchObject({ pid: process.pid, serviceGeneration: 3, state: 'ready' });
    expect(describeAutoMergeService('recovered', dir)).toBe(`auto-merge: ready (generation 3, pid ${process.pid})`);

    // The shutdown closes the team and asks the service to drain; the receipt must come back before it proceeds.
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: teamConfig('recovered', dir, { lifecycle_state: 'shutting_down' }),
      stateRevision: 2,
    });
    writeStatus(dir, 'recovered', { ...readStatus(dir, 'recovered'), state: 'drain_requested', unmerged: [] });
    await expect(awaitAutoMergeServiceFlush('recovered', dir, descriptor(dir), { timeoutMs: 5000, pollMs: 10 }))
      .resolves.toEqual({ state: 'drained', unmerged: [] });
    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
    expect(readStatus(dir, 'recovered')).toMatchObject({ state: 'drained', serviceGeneration: 3 });
  });

  it('leaves a status of this generation alone when the team is synced again', async () => {
    const dir = workdir('owned');
    writeStatus(dir, 'owned', {
      pid: DEAD_PID, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'ready', unmerged: [],
    });

    await expect(reconcileCommittedTeamServices(teamConfig('owned', dir), dir)).resolves.toBe('synced');
    expect(readStatus(dir, 'owned')).toMatchObject({ pid: DEAD_PID, serviceGeneration: 3, state: 'ready' });
  });

  it('stops the commit cadence before the drain when the shutdown asks for the drain', async () => {
    const dir = workdir('ordered');
    const order: string[] = [];
    cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'fallback-poll' });
    cadenceMocks.startFallbackPoller.mockImplementationOnce(() => ({
      stop: vi.fn(async () => { order.push('stop poller'); }),
    }));
    mergeMocks.drainAndStop.mockImplementationOnce(async () => {
      order.push('drain');
      return { unmerged: [] };
    });
    await expect(reconcileCommittedTeamServices(teamConfig('ordered', dir), dir)).resolves.toBe('synced');

    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: teamConfig('ordered', dir, { lifecycle_state: 'shutting_down' }),
      stateRevision: 2,
    });
    writeStatus(dir, 'ordered', {
      pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'drain_requested', unmerged: [],
    });
    await runAutoMergeServiceLoop(serviceInput('ordered', dir));

    expect(order).toEqual(['stop poller', 'drain']);
    expect(readStatus(dir, 'ordered')).toMatchObject({ state: 'drained', serviceGeneration: 3 });
  });

  it('writes the drained receipt and raises a cadence stop that failed, after the drain', async () => {
    const dir = workdir('stop-fails');
    cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'fallback-poll' });
    await expect(reconcileCommittedTeamServices(teamConfig('stop-fails', dir), dir)).resolves.toBe('synced');

    cadenceMocks.uninstallCommitCadence.mockRejectedValueOnce(new Error('hook file is locked'));
    monitorMocks.readRevisionedTeamConfig.mockResolvedValue({
      config: teamConfig('stop-fails', dir, { lifecycle_state: 'shutting_down' }),
      stateRevision: 2,
    });
    writeStatus(dir, 'stop-fails', {
      pid: process.pid, serviceGeneration: 3, serviceAttemptId: '3:owner', state: 'drain_requested', unmerged: [],
    });
    await expect(runAutoMergeServiceLoop(serviceInput('stop-fails', dir))).rejects.toThrow('service_teardown_incomplete');

    expect(mergeMocks.drainAndStop).toHaveBeenCalledTimes(1);
    expect(readStatus(dir, 'stop-fails')).toMatchObject({ state: 'drained', serviceGeneration: 3 });
  });

  it('does not write back the cadence or install a hook when a hand-off comes during the commit wait of a sync', async () => {
    const dir = workdir('handed');
    const worker = (name: string, index: number): WorkerInfo => ({
      name, index, role: 'executor', worker_cli: 'codex', assigned_tasks: [],
      worktree_path: `/repo/.omc/team/handed/worktrees/${name}`, launch_descriptor: launch('codex'),
    });
    const pollers: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
    cadenceMocks.startFallbackPoller.mockImplementation(() => {
      const poller = { stop: vi.fn(async () => undefined) };
      pollers.push(poller);
      return poller;
    });
    cadenceMocks.installCommitCadence.mockResolvedValue({ method: 'fallback-poll' });
    await expect(reconcileCommittedTeamServices(
      teamConfig('handed', dir, { worker_count: 2, workers: [worker('worker-1', 1), worker('worker-2', 2)] }),
      dir,
    )).resolves.toBe('synced');
    expect(pollers).toHaveLength(2);

    // worker-2 leaves the team: its commit is still running when the hand-off comes.
    let finishCommit!: () => void;
    pollers[1]!.stop.mockReturnValue(new Promise<void>((resolve) => { finishCommit = resolve; }));
    const installsBefore = cadenceMocks.installCommitCadence.mock.calls.length;
    const sync = reconcileCommittedTeamServices(
      teamConfig('handed', dir, { worker_count: 1, workers: [worker('worker-1', 1)] }),
      dir,
    );
    await waitFor(() => pollers[1]!.stop.mock.calls.length > 0);
    const handOff = stopTeamCadenceForHandOff('handed');
    finishCommit();
    await handOff;

    await expect(sync).resolves.toBe('repair_required');
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledTimes(installsBefore);
    // The hand-off stopped worker-1 once; the entry it removed was not restored, so a second hand-off has nothing to stop.
    expect(pollers[0]!.stop).toHaveBeenCalledTimes(1);
    await stopTeamCadenceForHandOff('handed');
    expect(pollers[0]!.stop).toHaveBeenCalledTimes(1);
    resumeTeamCadenceAfterHandOff('handed');
  });

  it('removes the hook that a sync installed when a hand-off came during the install, and starts no poller', async () => {
    const dir = workdir('handed-install');
    cadenceMocks.installCommitCadence.mockImplementationOnce(async (): Promise<{ method: 'fallback-poll' }> => {
      await stopTeamCadenceForHandOff('handed-install');
      return { method: 'fallback-poll' };
    });

    await expect(reconcileCommittedTeamServices(teamConfig('handed-install', dir), dir)).resolves.toBe('repair_required');

    expect(cadenceMocks.uninstallCommitCadence).toHaveBeenCalledWith(expect.objectContaining({
      workerName: 'worker-1', serviceGeneration: 3, attemptId: '3:owner',
    }));
    expect(cadenceMocks.startFallbackPoller).not.toHaveBeenCalled();
    resumeTeamCadenceAfterHandOff('handed-install');
  });
});

function serviceInput(teamName: string, dir: string): AutoMergeServiceInput {
  return {
    teamName,
    cwd: dir,
    instanceId: 'instance-a',
    workspaceRoot: dir,
    serviceGeneration: 3,
    serviceAttemptId: '3:owner',
  };
}
