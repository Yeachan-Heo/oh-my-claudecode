import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import type { PluginConfig } from '../../shared/types.js';
import type { PaneProcessTree, PaneTreeTermination } from '../tmux-session.js';
import type { TeamConfig, TmuxServerIdentity } from '../types.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';
import { absPath, teamStateRoot, TeamPaths } from '../state-paths.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';

const TEAM_INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const TASKS = [{ subject: 'demo', description: 'demo task' }];
const SCALE_ENV = { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv;
type WorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getWorkerLiveness>[0];
type WorkerLiveness = Awaited<ReturnType<typeof import('../tmux-session.js').getWorkerLiveness>>;
type OwnedWorkerLivenessInput = Parameters<typeof import('../tmux-session.js').getOwnedWorkerLiveness>[0];
type WorkerPaneMembershipInput = Parameters<typeof import('../tmux-session.js').workerPaneBelongsToOwnedProviderTarget>[0];

async function activateFixtureInstance(teamName: string, cwd: string, instanceId = TEAM_INSTANCE_ID): Promise<void> {
  const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
  await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await reserveTeamInstanceUnderLock({ teamName, cwd, instanceId });
    await mkdir(binding.state_root, { recursive: true });
    await writeFile(absPath(binding.cwd, TeamPaths.config(teamName)), JSON.stringify({
      name: teamName,
      instance_id: instanceId,
      tmux_session: 'demo-session:0',
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      leader_cwd: binding.cwd,
      team_state_root: binding.state_root,
    }));
    await activateTeamInstanceUnderLock(binding);
  });
}

const launchMetadata = {
  worker_cli: 'codex' as const,
  launch_attempt_id: 'attempt-1',
  launch_descriptor: { schema_version: 1 as const, provider: 'codex' as const, model: null,
    binary: '/usr/bin/codex', args: [] },
};

const modelContractMocks = vi.hoisted(() => ({
  buildWorkerArgv: vi.fn(),
  getWorkerEnv: vi.fn(),
  resolveDefaultWorkerModel: vi.fn(),
  validateWorkerLaunchDescriptor: vi.fn((value: unknown) => value),
  clearResolvedPathCache: vi.fn(),
  resolveValidatedBinaryPath: vi.fn((agentType: string) => `/usr/bin/${agentType}`),
}));

const teamOpsMocks = vi.hoisted(() => ({
  teamReadConfig: vi.fn(),
  teamWriteWorkerIdentity: vi.fn(),
  teamReadWorkerStatus: vi.fn(),
  teamAppendEvent: vi.fn(),
  writeAtomic: vi.fn(),
}));

const monitorMocks = vi.hoisted(() => ({
  withScalingLock: vi.fn(),
  saveTeamConfig: vi.fn(),
  migrateTeamConfigRevision: vi.fn(),
  readRevisionedTeamConfig: vi.fn(),
  saveTeamConfigAtRevision: vi.fn(),
  currentConfig: null as TeamConfig | null,
}));

const loaderMocks = vi.hoisted(() => ({
  // A test sets this to replace the plugin config that scaleUp loads; undefined keeps the empty default config.
  pluginConfig: undefined as PluginConfig | undefined,
}));

const tmuxSessionMocks = vi.hoisted(() => {
  const tmuxServerIdentity: TmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId: WorkerLivenessInput): Promise<WorkerLiveness> => 'dead');
  return {
    tmuxServerIdentity,
    sanitizeName: vi.fn((name: string) => name),
    isWorkerAlive: vi.fn(),
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return getWorkerLiveness(ownership.paneId);
    }),
    killWorkerPanes: vi.fn(),
    workerPaneBelongsToOwnedProviderTarget: vi.fn(async (input: WorkerPaneMembershipInput): Promise<boolean> =>
      input.provider !== 'tmux' || Boolean(input.tmuxServerIdentity)),
    splitTeamWorkerPaneWithEvidence: vi.fn(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
      provider: 'tmux' | 'cmux',
      identity?: TmuxServerIdentity,
    ) => ({
      commandSucceeded: true as const,
      provider,
      splitTarget,
      direction,
      rawOutput: provider === 'tmux' ? '%12\n' : 'cmux-worker-1\n',
      stderr: '',
      paneId: provider === 'tmux' ? '%12' : 'cmux-worker-1',
      ...(provider === 'tmux' ? { tmuxServerIdentity: identity ?? tmuxServerIdentity } : {}),
    })),
    adoptWorkerPaneOwnership: vi.fn(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: TmuxServerIdentity;
    }) => ({
      ok: true as const,
      ownership: {
        provider: input.provider ?? 'tmux',
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: input.leaderPaneId,
        reservedPaneIds: [],
        source: 'adopted' as const,
        ...(input.provider !== 'cmux'
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxServerIdentity }
          : {}),
      },
    })),
    spawnOwnedWorkerInPane: vi.fn(async (_session: string, ownership: { paneId: string }, cfg: { provider: string; instanceId?: string }) => ({
      ownership,
      provider: cfg.provider,
      attempt: { attempt_id: `attempt-${ownership.paneId}`, instance_id: cfg.instanceId, currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started' },
    })),
    killOwnedWorkerPane: vi.fn(async (): Promise<PaneTreeTermination | null> => null),
    waitForPaneReady: vi.fn(),
    capturePaneProcessTree: vi.fn(async (): Promise<PaneProcessTree | null> => null),
    terminatePaneProcessTree: vi.fn(async (): Promise<PaneTreeTermination> => ({ outcome: 'exited', survivors: [] })),
    warnPaneTreeSurvivors: vi.fn(),
    verifyTeamTargetOwnership: vi.fn(async (): Promise<{ kind: 'owned' }> => ({ kind: 'owned' })),
  };
});

const gitWorktreeMocks = vi.hoisted(() => ({
  ensureWorkerWorkspaceCopies: vi.fn(),
  ensureWorkerWorktree: vi.fn(),
  installWorktreeRootAgents: vi.fn(),
  removeWorkerWorktree: vi.fn(),
  restoreWorktreeRootAgents: vi.fn(),
  checkWorkerWorktreeRemovalSafety: vi.fn(),
  prepareWorkerWorktreeForRemoval: vi.fn(),
}));

const workerLaunchMocks = vi.hoisted(() => ({
  addToWorkerLaunchFencedCapture: vi.fn(async (_attempt: unknown, _items: unknown[]) => true),
  discardWorkerLaunchFencedCapture: vi.fn(async (_attempt: unknown) => undefined),
  loadWorkerLaunchAttempt: vi.fn(async () => ({ attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started' })),
  isWorkerLaunchAttemptAccepted: vi.fn(async () => true),
  retireWorkerLaunchAttempt: vi.fn(async () => true),
  terminateWorkerLaunchProvider: vi.fn(async () => true),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup()),
}));

vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return {
    ...actual,
    loadConfig: () => loaderMocks.pluginConfig ?? ({} as PluginConfig),
  };
});

// The real guard builds the worker environment; the spy records the options each scale-up passes.
vi.mock('../external-push-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../external-push-guard.js')>();
  return { ...actual, externalWorkerPushGuardEnv: vi.fn(actual.externalWorkerPushGuardEnv) };
});

vi.mock('../model-contract.js', async (importOriginal) => ({
  assertSandboxAllowsWorktreeFlow: vi.fn(),
  // The worker overlay asks the contract whether the agent runs in prompt mode; it is the real function here.
  isPromptModeAgent: (await importOriginal<typeof import('../model-contract.js')>()).isPromptModeAgent,
  buildWorkerArgv: modelContractMocks.buildWorkerArgv,
  clearResolvedPathCache: modelContractMocks.clearResolvedPathCache,
  resolveValidatedBinaryPath: modelContractMocks.resolveValidatedBinaryPath,
  getWorkerEnv: modelContractMocks.getWorkerEnv,
  withPrFlowEnv: (await importOriginal<typeof import('../model-contract.js')>()).withPrFlowEnv,
  hostLaunchBinary: (await importOriginal<typeof import('../model-contract.js')>()).hostLaunchBinary,
  readGuardDecision: (await importOriginal<typeof import('../model-contract.js')>()).readGuardDecision,
  recordableLaunchEnv: (await importOriginal<typeof import('../model-contract.js')>()).recordableLaunchEnv,
  buildValidatedWorkerLaunchDescriptor: (await importOriginal<typeof import('../model-contract.js')>()).buildValidatedWorkerLaunchDescriptor,
  resolveDefaultWorkerModel: modelContractMocks.resolveDefaultWorkerModel,
  validateWorkerLaunchDescriptor: modelContractMocks.validateWorkerLaunchDescriptor,
  assertHeadlessSupported: () => {},
  isHeadlessSupportedOnPlatform: () => true,
}));

vi.mock('../team-ops.js', () => ({
  teamReadConfig: teamOpsMocks.teamReadConfig,
  teamWriteWorkerIdentity: teamOpsMocks.teamWriteWorkerIdentity,
  teamReadWorkerStatus: teamOpsMocks.teamReadWorkerStatus,
  teamAppendEvent: teamOpsMocks.teamAppendEvent,
  writeAtomic: teamOpsMocks.writeAtomic,
}));

vi.mock('../monitor.js', () => ({
  withScalingLock: monitorMocks.withScalingLock,
  saveTeamConfig: monitorMocks.saveTeamConfig,
  migrateTeamConfigRevision: monitorMocks.migrateTeamConfigRevision,
  readRevisionedTeamConfig: monitorMocks.readRevisionedTeamConfig,
  saveTeamConfigAtRevision: monitorMocks.saveTeamConfigAtRevision,
}));

vi.mock('../tmux-session.js', () => ({
  // Provider routing helpers stay real: the module cannot be partially
  // imported here because its imports hit this suite's other mocks.
  isHerdrSessionTarget: (value?: string | null) => typeof value === 'string' && value.trim().startsWith('herdr:'),
  providerForTeamTarget: (sessionName?: string | null, paneId?: string | null) => {
    if ((typeof sessionName === 'string' && sessionName.trim().startsWith('herdr:'))
      || (typeof paneId === 'string' && /^w[0-9a-z]+:p[0-9a-z]+$/i.test(paneId.trim()))) return 'herdr';
    if ((typeof sessionName === 'string' && sessionName.startsWith('cmux:'))
      || (typeof paneId === 'string' && paneId.trim().length > 0 && !paneId.trim().startsWith('%'))) return 'cmux';
    return 'tmux';
  },
  sanitizeName: tmuxSessionMocks.sanitizeName,
  isWorkerAlive: tmuxSessionMocks.isWorkerAlive,
  getWorkerLiveness: tmuxSessionMocks.getWorkerLiveness,
  getOwnedWorkerLiveness: tmuxSessionMocks.getOwnedWorkerLiveness,
  killWorkerPanes: tmuxSessionMocks.killWorkerPanes,
  workerPaneBelongsToOwnedProviderTarget: tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget,
  splitTeamWorkerPaneWithEvidence: tmuxSessionMocks.splitTeamWorkerPaneWithEvidence,
  adoptWorkerPaneOwnership: tmuxSessionMocks.adoptWorkerPaneOwnership,
  spawnOwnedWorkerInPane: tmuxSessionMocks.spawnOwnedWorkerInPane,
  killOwnedWorkerPane: tmuxSessionMocks.killOwnedWorkerPane,
  waitForPaneReady: tmuxSessionMocks.waitForPaneReady,
  capturePaneProcessTree: tmuxSessionMocks.capturePaneProcessTree,
  terminatePaneProcessTree: tmuxSessionMocks.terminatePaneProcessTree,
  warnPaneTreeSurvivors: tmuxSessionMocks.warnPaneTreeSurvivors,
  verifyTeamTargetOwnership: tmuxSessionMocks.verifyTeamTargetOwnership,
}));

vi.mock('../git-worktree.js', () => ({
  ensureWorkerWorkspaceCopies: gitWorktreeMocks.ensureWorkerWorkspaceCopies,
  ensureWorkerWorktree: gitWorktreeMocks.ensureWorkerWorktree,
  installWorktreeRootAgents: gitWorktreeMocks.installWorktreeRootAgents,
  removeWorkerWorktree: gitWorktreeMocks.removeWorkerWorktree,
  restoreWorktreeRootAgents: gitWorktreeMocks.restoreWorktreeRootAgents,
  checkWorkerWorktreeRemovalSafety: gitWorktreeMocks.checkWorkerWorktreeRemovalSafety,
  prepareWorkerWorktreeForRemoval: gitWorktreeMocks.prepareWorkerWorktreeForRemoval,
}));

vi.mock('../runtime-owner-client.js', () => ({ resolveRuntimeCliPath: () => '/runtime-cli.js' }));
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...workerLaunchMocks,
  // The guard environment (external-push-guard.ts) builds the worker env with the real function.
  buildProviderEnvironment: (await importOriginal<typeof import('../worker-launch-ack.js')>()).buildProviderEnvironment,
}));

import { externalWorkerPushGuardEnv } from '../external-push-guard.js';
import { scaleUp } from '../scaling.js';

describe('scaleUp workspace copies', () => {
  let cwd: string;
  let config: TeamConfig;
  let previousStateDir: string | undefined;

  function makeConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
    const base: TeamConfig = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: 0,
      max_workers: 20,
      workers: [],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      next_task_id: 2,
      next_worker_index: 1,
      leader_pane_id: '%0',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      team_state_root: teamStateRoot(cwd, 'demo-team'),
    };
    return { ...base, ...overrides };
  }

  /** The workspace folder above the two repositories. */
  function workspaceRepos(): Array<{ name: string; repo_root: string }> {
    return [
      { name: 'backend', repo_root: join(resolve(cwd), 'backend') },
      { name: 'frontend', repo_root: join(resolve(cwd), 'frontend') },
    ];
  }

  /** The repositories as ensureWorkerWorkspaceCopies receives them. */
  function workspaceRepoArgs(): Array<{ name: string; repoRoot: string }> {
    return [
      { name: 'backend', repoRoot: join(resolve(cwd), 'backend') },
      { name: 'frontend', repoRoot: join(resolve(cwd), 'frontend') },
    ];
  }

  /** A worker folder holding one copy per repository, as ensureWorkerWorkspaceCopies returns it. */
  function copiesFor(workerName: string) {
    const path = join(resolve(cwd), '.omc', 'team', 'demo-team', 'worktrees', workerName);
    mkdirSync(path, { recursive: true });
    return {
      path,
      branch: 'HEAD',
      workerName,
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'detached' as const,
      detached: true,
      created: true,
      reused: false,
      members: [
        { name: 'backend', repoRoot: join(resolve(cwd), 'backend'), path: join(path, 'backend'), branch: null, baseCommit: 'a'.repeat(40) },
        { name: 'frontend', repoRoot: join(resolve(cwd), 'frontend'), path: join(path, 'frontend'), branch: null, baseCommit: 'b'.repeat(40) },
      ],
    };
  }

  /** A worker folder of a single-repository team, as ensureWorkerWorktree returns it. */
  function singleFor(workerName: string) {
    const path = join(resolve(cwd), '.omc', 'team', 'demo-team', 'worktrees', workerName);
    mkdirSync(path, { recursive: true });
    return {
      path,
      branch: 'HEAD',
      workerName,
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'detached' as const,
      detached: true,
      created: true,
      reused: false,
    };
  }

  /** A stored worker that has no entry in the team's worktrees metadata. */
  const firstWorker = {
    name: 'worker-1',
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    pane_id: '%1',
    ...launchMetadata,
  };

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-scaling-workspace-')));
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(cwd, '.omc-state');

    vi.clearAllMocks();
    loaderMocks.pluginConfig = undefined;
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementation(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup());
    monitorMocks.currentConfig = null;
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    tmuxSessionMocks.getOwnedWorkerLiveness.mockClear();
    tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: OwnedWorkerLivenessInput): Promise<WorkerLiveness> => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return tmuxSessionMocks.getWorkerLiveness(ownership.paneId);
    });
    tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockReset();
    tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockResolvedValue(true);
    tmuxSessionMocks.splitTeamWorkerPaneWithEvidence.mockReset();
    tmuxSessionMocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
      provider: 'tmux' | 'cmux',
      identity?: TmuxServerIdentity,
    ) => ({
      commandSucceeded: true as const,
      provider,
      splitTarget,
      direction,
      rawOutput: provider === 'tmux' ? '%12\n' : 'cmux-worker-1\n',
      stderr: '',
      paneId: provider === 'tmux' ? '%12' : 'cmux-worker-1',
      ...(provider === 'tmux' ? { tmuxServerIdentity: identity ?? tmuxSessionMocks.tmuxServerIdentity } : {}),
    }));
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockReset();
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementation(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: TmuxServerIdentity;
    }) => ({
      ok: true as const,
      ownership: {
        provider: input.provider ?? 'tmux',
        providerTarget: input.providerTarget,
        paneId: input.paneId,
        splitTarget: '',
        leaderPaneId: input.leaderPaneId,
        reservedPaneIds: [],
        source: 'adopted' as const,
        ...(input.provider !== 'cmux'
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxSessionMocks.tmuxServerIdentity }
          : {}),
      },
    }));

    monitorMocks.withScalingLock.mockImplementation(async (
      _teamName: string,
      _leaderCwd: string,
      fn: () => Promise<unknown>,
    ) => fn());
    monitorMocks.migrateTeamConfigRevision.mockImplementation(async () => {
      const current = await teamOpsMocks.teamReadConfig() as TeamConfig | null;
      monitorMocks.currentConfig = current;
      return current ? { config: current, stateRevision: current.state_revision ?? 0 } : null;
    });
    monitorMocks.readRevisionedTeamConfig.mockImplementation(async () => monitorMocks.currentConfig
      ? { config: monitorMocks.currentConfig, stateRevision: monitorMocks.currentConfig.state_revision ?? 0 } : null);
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (next: TeamConfig, expectedRevision: number) => {
      if (!monitorMocks.currentConfig || (monitorMocks.currentConfig.state_revision ?? 0) !== expectedRevision) return false;
      monitorMocks.currentConfig = next;
      return true;
    });
    config = makeConfig();
    teamOpsMocks.teamReadConfig.mockImplementation(async () => config);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    modelContractMocks.getWorkerEnv.mockImplementation((teamName: string, workerName: string, agentType: string) => ({
      OMC_TEAM_WORKER: `${teamName}/${workerName}`,
      OMC_TEAM_NAME: teamName,
      OMC_WORKER_AGENT_TYPE: agentType,
    }));
    tmuxSessionMocks.waitForPaneReady.mockResolvedValue(undefined);
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockReset();
    gitWorktreeMocks.ensureWorkerWorktree.mockReset();
    gitWorktreeMocks.installWorktreeRootAgents.mockReset();
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    gitWorktreeMocks.removeWorkerWorktree.mockReset();
    gitWorktreeMocks.restoreWorktreeRootAgents.mockReset();
    gitWorktreeMocks.restoreWorktreeRootAgents.mockReturnValue({ restored: true });
    gitWorktreeMocks.checkWorkerWorktreeRemovalSafety.mockReset();
    gitWorktreeMocks.prepareWorkerWorktreeForRemoval.mockReset();
    await activateFixtureInstance('demo-team', cwd);
  });

  afterEach(() => {
    if (cwd) {
      removeWithPushGuards(cwd);
    }
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  it('gives a scale-up worker a copy of each repository of the team', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: workspaceRepos() });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    const result = await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).toHaveBeenCalledTimes(1);
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).toHaveBeenCalledWith(
      'demo-team', 'worker-1', resolve(cwd), workspaceRepoArgs(), { mode: 'detached' },
    );
    expect(gitWorktreeMocks.ensureWorkerWorktree).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
  });

  it('gives the scaled worker both copies when the first worker has no entry in worktrees metadata', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 1,
      next_worker_index: 2,
      worktree_mode: 'detached',
      workspace_repos: workspaceRepos(),
      workers: [firstWorker],
    });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    const result = await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).toHaveBeenCalledTimes(1);
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).toHaveBeenCalledWith(
      'demo-team', 'worker-2', resolve(cwd), workspaceRepoArgs(), { mode: 'detached' },
    );
    expect(gitWorktreeMocks.installWorktreeRootAgents).toHaveBeenCalledWith(
      'demo-team', 'worker-2', resolve(cwd), copiesFor('worker-2').path, expect.any(String),
    );
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
  });

  it('rolls back only the new worker when the second copy fails', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 1,
      next_worker_index: 2,
      worktree_mode: 'detached',
      workspace_repos: workspaceRepos(),
      workers: [firstWorker],
    });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementationOnce(() => {
      throw new Error('workspace_copy_failed: frontend: boom');
    });

    const result = await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('workspace_copy_failed: frontend: boom') });
    expect(result).not.toMatchObject({ error: expect.stringContaining('rollback incomplete') });
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledTimes(1);
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  it('links the packages of each copy when team.ops.linkNodeModules is true', async () => {
    loaderMocks.pluginConfig = { team: { ops: { linkNodeModules: true } } } as PluginConfig;
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: workspaceRepos() });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    const result = await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(result).toMatchObject({ ok: true });
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).toHaveBeenCalledWith(
      'demo-team', 'worker-1', resolve(cwd), workspaceRepoArgs(), { mode: 'detached', linkNodeModules: true },
    );
  });

  it('does not link the packages of the copies by default', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: workspaceRepos() });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    const options = gitWorktreeMocks.ensureWorkerWorkspaceCopies.mock.calls[0]?.[4];
    expect(options).toEqual({ mode: 'detached' });
    expect(options).not.toHaveProperty('linkNodeModules');
  });

  it('lists the repositories of the team in the worker instructions', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: workspaceRepos() });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(gitWorktreeMocks.installWorktreeRootAgents).toHaveBeenCalledWith(
      'demo-team', 'worker-1', resolve(cwd), expect.any(String), expect.stringContaining('backend/, frontend/'),
    );
  });

  it('refuses pushes in every repository for a worker of a multi-repository team', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: workspaceRepos() });
    gitWorktreeMocks.ensureWorkerWorkspaceCopies.mockImplementation((_team: string, workerName: string) => copiesFor(workerName));

    await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(externalWorkerPushGuardEnv).toHaveBeenCalledWith(expect.objectContaining({
      workerName: 'worker-1',
      refuseEverywhere: true,
    }));
  });

  it('keeps the single worktree and its guard for a single-repository team', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached' });
    gitWorktreeMocks.ensureWorkerWorktree.mockImplementation((_team: string, workerName: string) => singleFor(workerName));

    const result = await scaleUp('demo-team', 1, 'codex', TASKS, cwd, SCALE_ENV);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    expect(gitWorktreeMocks.ensureWorkerWorkspaceCopies).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.ensureWorkerWorktree).toHaveBeenCalledWith(
      'demo-team', 'worker-1', resolve(cwd), { mode: 'detached', requireCleanLeader: true },
    );
    expect(externalWorkerPushGuardEnv).toHaveBeenCalledWith(expect.objectContaining({ refuseEverywhere: false }));
  });
});
