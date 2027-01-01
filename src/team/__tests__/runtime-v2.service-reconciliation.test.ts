import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ownerEpoch from '../team-owner-epoch.js';
import { absPath, TeamPaths } from '../state-paths.js';

const { publishOwnerEpoch, currentProcessStartIdentity } = ownerEpoch;
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { reconcileCommittedTeamServices } from '../runtime-v2.js';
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

function initRepo(repo: string): void {
  execFileSync('git', ['init', '-q', repo]);
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
}

// Real detached worktree; `rebaseHead` writes the rebase-merge state Git keeps while a rebase is in progress.
function detachedWorktree(repo: string, path: string, rebaseHead?: string): void {
  execFileSync('git', ['worktree', 'add', '--detach', path, 'HEAD'], { cwd: repo, stdio: 'pipe' });
  if (!rebaseHead) return;
  const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: path, encoding: 'utf-8' }).trim();
  mkdirSync(join(gitDir, 'rebase-merge'), { recursive: true });
  writeFileSync(join(gitDir, 'rebase-merge', 'head-name'), `refs/heads/${rebaseHead}\n`);
}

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

  it('passes only fresh launch bases after verifying the registered worktree and branch', async () => {
    const team = config({ name: 'handoff' });
    const bases = { 'worker-1': 'a'.repeat(40), 'worker-2': 'b'.repeat(40) };
    for (const worker of team.workers) {
      worker.worktree_created = worker.name === 'worker-1';
      worker.worktree_branch = worktrees.getBranchName(team.name, worker.name);
      worker.worktree_path = worktrees.getWorktreePath('/repo', team.name, worker.name);
    }
    const branch = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch').mockReturnValueOnce('other')
      .mockImplementation((_, path) => team.workers.find(w => w.worktree_path === path)?.worktree_branch);
    try {
      await expect(reconcileCommittedTeamServices(team, '/repo', bases)).resolves.toBe('repair_required');
      expect(mergeMocks.startMergeOrchestrator).not.toHaveBeenCalled();
      cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'fallback-poll' })
        .mockResolvedValueOnce({ method: 'fallback-poll' });
      await expect(reconcileCommittedTeamServices(team, '/repo', bases)).resolves.toBe('synced');
      await expect(reconcileCommittedTeamServices(team, '/repo')).resolves.toBe('synced');
      expect(mergeMocks.registerWorker.mock.calls).toEqual([['worker-1', bases['worker-1']], ['worker-2']]);
      const initialSweep = { repoRoot: '/repo', teamName: team.name };
      expect(cadenceMocks.startFallbackPoller.mock.calls).toEqual([
        [team.workers[0].worktree_path, 'worker-1', '/repo', { checkServiceOwnership: undefined, initialSweep }],
        [team.workers[1].worktree_path, 'worker-2', '/repo', { checkServiceOwnership: undefined, initialSweep }],
      ]);
    } finally {
      branch.mockRestore();
    }
  });

  it('fences both pollers when the owner epoch or service attempt changes between iterations', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'service-fence-'));
    const name = 'fenced';
    const workerName = 'worker-1';
    const branch = worktrees.getBranchName(name, workerName);
    execFileSync('git', ['init', '-q', cwd]);
    const workspace = join(cwd, 'pkg');
    mkdirSync(workspace);
    const path = worktrees.getWorktreePath(workspace, name, workerName);
    const registered = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch').mockReturnValue(branch);
    try {
      const team = config({
        name, lifecycle_state: 'active', runtime_owner_epoch: publishOwnerEpoch(cwd, name, 1),
        worker_count: 1, workers: [{ ...config().workers[0], worktree_created: true, worktree_branch: branch, worktree_path: path }],
      });
      team.leader_cwd = workspace;
      team.service_descriptor!.workspace_root = workspace;
      const configPath = absPath(cwd, TeamPaths.config(name));
      writeFileSync(configPath, JSON.stringify(team));
      cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'fallback-poll' });
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');
      const options = mergeMocks.startMergeOrchestrator.mock.calls[0]![0];
      const guard = options.ownsService;
      expect(mergeMocks.registerWorker).toHaveBeenCalledWith(workerName);
      expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledWith(path, workerName, workspace, {
        checkServiceOwnership: options.checkServiceOwnership, initialSweep: { repoRoot: workspace, teamName: name },
      });
      expect(options.checkServiceOwnership()).toBe('owned');
      expect(guard()).toBe(true);
      writeFileSync(configPath, JSON.stringify({ ...team, service_descriptor: { ...team.service_descriptor, service_attempt_id: 'new' } }));
      expect(guard()).toBe(false);
      writeFileSync(configPath, JSON.stringify(team));
      publishOwnerEpoch(cwd, name, 2);
      expect(guard()).toBe(false);
    } finally {
      registered.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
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

  it('replaces a fallback poller that stopped itself after ownership returns', async () => {
    const team = config({ name: 'demo-poller-restart', worker_count: 1,
      workers: [config().workers[0]!] });
    const stoppedPoller = { stop: vi.fn(), isStopped: () => true };
    const livePoller = { stop: vi.fn(), isStopped: () => false };
    cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'fallback-poll' });
    cadenceMocks.startFallbackPoller.mockReturnValueOnce(stoppedPoller).mockReturnValueOnce(livePoller);

    await expect(reconcileCommittedTeamServices(team, '/repo')).resolves.toBe('synced');
    expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledTimes(1);
    await expect(reconcileCommittedTeamServices(team, '/repo')).resolves.toBe('synced');
    expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledTimes(2);
    expect(cadenceMocks.startFallbackPoller.mock.calls[1]).toEqual([
      team.workers[0]!.worktree_path, 'worker-1', '/repo', { checkServiceOwnership: undefined },
    ]);
    await expect(reconcileCommittedTeamServices(team, '/repo')).resolves.toBe('synced');
    expect(cadenceMocks.startFallbackPoller).toHaveBeenCalledTimes(2);
    expect(cadenceMocks.installCommitCadence).toHaveBeenCalledTimes(1);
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

  it('reports a committed scale-up synced only after the current owner registers the workers', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'service-scale-'));
    try {
      const name = 'scaled';
      const instanceId = '11111111-1111-4111-8111-111111111111';
      const callerPid = process.pid + 1000;
      const team = config({
        name, instance_id: instanceId, lifecycle_state: 'active',
        runtime_owner_epoch: publishOwnerEpoch(cwd, name, 1),
        active_scale_up: {
          instance_id: instanceId, operation_id: 'scale-1', phase: 'committed', pid: callerPid,
          process_started_at: 'linux:123', state_revision: 2,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        },
      });
      team.service_descriptor!.workspace_root = cwd;
      monitorMocks.readRevisionedTeamConfig.mockResolvedValue({ config: team, stateRevision: 2 });
      writeFileSync(absPath(cwd, TeamPaths.config(name)), JSON.stringify(team));
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');

      vi.stubGlobal('process', Object.create(process, { pid: { value: callerPid } }));
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');
      expect(mergeMocks.startMergeOrchestrator).toHaveBeenCalledTimes(1);
      expect(mergeMocks.registerWorker).toHaveBeenCalledTimes(2);
      publishOwnerEpoch(cwd, name, 2, { pid: team.runtime_owner_epoch!.pid });
      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('repair_required');
    } finally {
      vi.unstubAllGlobals();
      rmSync(cwd, { recursive: true, force: true });
    }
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

  it('takes over when the first worker is mid-rebase and registers and installs every worker', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'service-rebase-takeover-'));
    const name = 'rebase-takeover';
    const base = config().workers;
    const branches = base.map((worker) => worktrees.getBranchName(name, worker.name));
    let registered: { mockRestore: () => void } | undefined;
    try {
      initRepo(cwd);
      const paths = base.map((worker) => worktrees.getWorktreePath(cwd, name, worker.name));
      registered = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch')
        .mockImplementation((_root, wtPath) => (wtPath === paths[0] ? 'HEAD' : branches[1]));
      detachedWorktree(cwd, paths[0]!, branches[0]);
      const team = config({
        name, lifecycle_state: 'active', runtime_owner_epoch: publishOwnerEpoch(cwd, name, 1),
        workers: base.map((worker, i) => ({
          ...worker, worktree_created: true, worktree_branch: branches[i], worktree_path: paths[i],
        })),
      });
      team.service_descriptor!.workspace_root = cwd;
      writeFileSync(absPath(cwd, TeamPaths.config(name)), JSON.stringify(team));

      await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('synced');
      expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
      expect(cadenceMocks.installCommitCadence.mock.calls.map(([context]) => context!.workerName))
        .toEqual(['worker-1', 'worker-2']);
    } finally {
      registered?.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('allows a verified in-progress rebase during initial owner registration', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'service-rebase-startup-'));
    const name = 'rebase-startup';
    const base = config().workers;
    const branches = base.map((worker) => worktrees.getBranchName(name, worker.name));
    let registered: { mockRestore: () => void } | undefined;
    try {
      initRepo(cwd);
      const paths = base.map((worker) => worktrees.getWorktreePath(cwd, name, worker.name));
      registered = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch')
        .mockImplementation((_root, wtPath) => (wtPath === paths[0] ? 'HEAD' : branches[1]));
      detachedWorktree(cwd, paths[0]!, branches[0]);
      const team = config({
        name, lifecycle_state: 'active', runtime_owner_epoch: publishOwnerEpoch(cwd, name, 1),
        workers: base.map((worker, i) => ({
          ...worker, worktree_created: true, worktree_branch: branches[i], worktree_path: paths[i],
        })),
      });
      team.service_descriptor!.workspace_root = cwd;
      writeFileSync(absPath(cwd, TeamPaths.config(name)), JSON.stringify(team));

      await expect(reconcileCommittedTeamServices(team, cwd, {
        'worker-1': 'a'.repeat(40),
        'worker-2': 'b'.repeat(40),
      })).resolves.toBe('synced');
      expect(mergeMocks.registerWorker.mock.calls.map(([worker]) => worker)).toEqual(['worker-1', 'worker-2']);
      expect(cadenceMocks.installCommitCadence.mock.calls.map(([context]) => context!.workerName))
        .toEqual(['worker-1', 'worker-2']);
    } finally {
      registered?.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('still refuses a detached worker worktree that is not rebasing its own branch', async () => {
    const name = 'detached-refusal';
    const branch = worktrees.getBranchName(name, 'worker-1');
    // Plain detached HEAD, then a rebase of another worker's branch.
    for (const rebaseHead of [undefined, worktrees.getBranchName(name, 'worker-2')]) {
      const cwd = mkdtempSync(join(tmpdir(), 'service-detached-refusal-'));
      let registered: { mockRestore: () => void } | undefined;
      try {
        initRepo(cwd);
        const path = worktrees.getWorktreePath(cwd, name, 'worker-1');
        registered = vi.spyOn(worktrees, 'getRegisteredWorktreeBranch').mockReturnValue('HEAD');
        detachedWorktree(cwd, path, rebaseHead);
        const team = config({
          name, lifecycle_state: 'active', runtime_owner_epoch: publishOwnerEpoch(cwd, name, 1), worker_count: 1,
          workers: [{ ...config().workers[0]!, worktree_created: true, worktree_branch: branch, worktree_path: path }],
        });
        team.service_descriptor!.workspace_root = cwd;
        writeFileSync(absPath(cwd, TeamPaths.config(name)), JSON.stringify(team));
        expect(team.workers[0]!.worktree_path).toBe(worktrees.getWorktreePath(cwd, name, 'worker-1'));

        await expect(reconcileCommittedTeamServices(team, cwd)).resolves.toBe('repair_required');
        expect(mergeMocks.registerWorker).not.toHaveBeenCalled();
        expect(cadenceMocks.installCommitCadence).not.toHaveBeenCalled();
      } finally {
        registered?.mockRestore();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  });

  it('reports repair_required when cadence ownership refuses the install instead of reporting synced', async () => {
    cadenceMocks.installCommitCadence.mockResolvedValueOnce({ method: 'none' });

    await expect(reconcileCommittedTeamServices(config({ name: 'demo-cadence-none' }), '/repo')).resolves.toBe('repair_required');
    expect(cadenceMocks.startFallbackPoller).not.toHaveBeenCalled();
  });


});
