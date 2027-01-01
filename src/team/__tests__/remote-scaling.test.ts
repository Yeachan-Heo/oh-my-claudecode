import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile } from 'fs/promises';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { RemoteError } from '../../../scripts/lib/remote-runs.mjs';
import type { PluginConfig } from '../../shared/types.js';
import type { PaneProcessTree, PaneTreeTermination } from '../tmux-session.js';
import type { RemoteFinalizeResult, RemoteWorkerContext } from '../remote-launch.js';
import type { TeamConfig, TmuxServerIdentity, WorkerInfo } from '../types.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';
import { absPath, teamStateRoot, TeamPaths } from '../state-paths.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';

const TEAM_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const TASKS = [{ subject: 'demo', description: 'demo task' }];
const SCALE_ENV = { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv;
const FIXTURE_LAUNCH_DESCRIPTOR = {
  schema_version: 1 as const,
  provider: 'claude' as const,
  model: null,
  binary: '/usr/bin/claude',
  args: [] as string[],
};
const REMOTE = { host: 'build', workspace: '/srv/app', worker_id: 'rw-demo-team-worker-2' };
/** The message finalizeRemoteWorker gives when the host has no copy of a worker the leader still links. */
const UNKNOWN_COPY = 'build has no copy of worker-2 under the current grant, so its work was not checked there. It may be under the previous grant, in remote-workers/rw-demo-team-worker-2 on build. Nothing was removed there.';

const tmuxUtilsMocks = vi.hoisted(() => ({
  tmuxExec: vi.fn(),
  tmuxSpawn: vi.fn(),
}));

const modelContractMocks = vi.hoisted(() => ({
  buildWorkerArgv: vi.fn(),
  getWorkerEnv: vi.fn(),
  resolveClaudeWorkerModel: vi.fn(),
  resolveDefaultWorkerModel: vi.fn(),
  validateWorkerLaunchDescriptor: vi.fn((value: unknown) => value),
  clearResolvedPathCache: vi.fn(),
  resolveValidatedBinaryPath: vi.fn(() => '/usr/bin/claude'),
}));

const teamOpsMocks = vi.hoisted(() => ({
  teamReadConfig: vi.fn(),
  teamWriteWorkerIdentity: vi.fn(),
  teamReadWorkerStatus: vi.fn(),
  teamAppendEvent: vi.fn(),
  writeAtomic: vi.fn(),
  teamReturnTasksOfReleasedWorker: vi.fn(async (_teamName: string, _workerName: string, _cwd: string): Promise<string[]> => []),
}));

const monitorMocks = vi.hoisted(() => ({
  withScalingLock: vi.fn(),
  saveTeamConfig: vi.fn(),
  migrateTeamConfigRevision: vi.fn(),
  readRevisionedTeamConfig: vi.fn(),
  saveTeamConfigAtRevision: vi.fn(),
}));

const processIdentityMocks = vi.hoisted(() => ({
  currentProcessStartIdentity: vi.fn(),
  isProcessIdentityDead: vi.fn(),
}));

// The remote launch module, stubbed with the signatures of its contract: the finalize and park of a remote worker.
const remoteLaunchMocks = vi.hoisted(() => ({
  parkRemoteWorker: vi.fn(async (_worker: WorkerInfo, _context: RemoteWorkerContext): Promise<{ missing: boolean }> => ({ missing: false })),
  finalizeRemoteWorker: vi.fn(async (_worker: WorkerInfo, _context: RemoteWorkerContext): Promise<RemoteFinalizeResult> => ({
    outcome: 'removed',
    warnings: [],
  })),
}));

function currentPlatformProcessIdentity(pid: number): string {
  if (process.platform === 'linux') return `linux:${pid}`;
  if (process.platform === 'win32') return `win32:${pid}`;
  if (process.platform === 'darwin') return `darwin:${pid}:0`;
  return `${process.platform}:identity-${pid}`;
}

vi.mock('../remote-launch.js', () => ({
  parkRemoteWorker: remoteLaunchMocks.parkRemoteWorker,
  finalizeRemoteWorker: remoteLaunchMocks.finalizeRemoteWorker,
}));

vi.mock('../team-owner-epoch.js', () => ({
  currentProcessStartIdentity: processIdentityMocks.currentProcessStartIdentity,
  isProcessIdentityDead: processIdentityMocks.isProcessIdentityDead,
  isValidProcessStartIdentity: (value: unknown) => typeof value === 'string' && /^(linux|darwin|win32):/.test(value),
}));

const tmuxSessionMocks = vi.hoisted(() => {
  const tmuxServerIdentity: TmuxServerIdentity = {
    socket_path: '/tmp/omc-test-tmux.sock',
    server_pid: 4242,
    process_started_at: process.platform === 'darwin'
      ? 'darwin:1700000000:123456'
      : 'linux:01234567-89ab-cdef-0123-456789abcdef:424242',
  };
  const getWorkerLiveness = vi.fn(async (_paneId?: string): Promise<'alive' | 'dead' | 'unknown'> => 'dead');
  return {
    tmuxServerIdentity,
    sanitizeName: vi.fn((name: string) => name),
    getWorkerLiveness,
    getOwnedWorkerLiveness: vi.fn(async (ownership: { provider: string; tmuxServerIdentity?: TmuxServerIdentity; paneId: string }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown' as const;
      return getWorkerLiveness(ownership.paneId);
    }),
    killWorkerPanes: vi.fn(),
    workerPaneBelongsToOwnedProviderTarget: vi.fn(async (input: {
      provider: 'tmux' | 'cmux';
      providerTarget: string;
      paneId: string;
      tmuxServerIdentity?: TmuxServerIdentity;
    }) => {
      if (input.provider === 'tmux' && !input.tmuxServerIdentity) return false;
      const format = input.providerTarget.includes(':')
        ? '#{session_name}:#{window_index}'
        : '#{session_name}';
      const probed = tmuxUtilsMocks.tmuxSpawn(['display-message', '-t', input.paneId, '-p', format]);
      return probed.status === 0 && probed.stdout.trim() === input.providerTarget;
    }),
    splitTeamWorkerPaneWithEvidence: vi.fn(async (
      splitTarget: string,
      direction: 'right' | 'down',
      cwd: string,
      provider: 'tmux' | 'cmux',
      identity?: TmuxServerIdentity,
    ) => {
      if (provider === 'tmux' && !identity) {
        return {
          commandSucceeded: false as const,
          provider,
          splitTarget,
          direction,
          rawOutput: '',
          stderr: 'tmux_server_identity_unknown',
          paneId: null,
        };
      }
      const spawned = tmuxUtilsMocks.tmuxSpawn([
        'split-window',
        direction === 'right' ? '-h' : '-v',
        '-t', splitTarget,
        '-d', '-P', '-F', '#{pane_id}',
        '-c', cwd,
      ]);
      const paneId = spawned.stdout.trim();
      return {
        commandSucceeded: true as const,
        provider,
        splitTarget,
        direction,
        rawOutput: spawned.stdout,
        stderr: spawned.stderr ?? '',
        paneId: paneId.length > 0 ? paneId : null,
        ...(provider === 'tmux' && identity ? { tmuxServerIdentity: identity } : {}),
      };
    }),
    adoptWorkerPaneOwnership: vi.fn(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: TmuxServerIdentity;
    }): Promise<{ ok: boolean; reason?: string; ownership?: Record<string, unknown> }> => ({
      ok: true as const,
      ownership: {
        provider: input.provider ?? 'tmux' as const,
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
    spawnOwnedWorkerInPane: vi.fn(async (_session: string, ownership: { paneId: string }, config: { provider: string; instanceId?: string }) => ({
      ownership,
      provider: config.provider,
      attempt: { attempt_id: `attempt-${ownership.paneId}`, instance_id: config.instanceId, currentPath: '/tmp/current', decisionPath: '/tmp/decision',
        startedPath: '/tmp/started' },
    })),
    killOwnedWorkerPane: vi.fn(async (ownership: { paneId: string }): Promise<PaneTreeTermination> => {
      tmuxUtilsMocks.tmuxExec(['kill-pane', '-t', ownership.paneId], { stdio: 'pipe' });
      return { outcome: 'exited', survivors: [] };
    }),
    waitForPaneReady: vi.fn(),
    capturePaneProcessTree: vi.fn(async (): Promise<PaneProcessTree | null> => null),
    terminatePaneProcessTree: vi.fn<(tree: unknown) => Promise<PaneTreeTermination>>(async () => ({ outcome: 'exited', survivors: [] })),
    warnPaneTreeSurvivors: vi.fn(),
    verifyTeamTargetOwnership: vi.fn(async (_target: { paneId: string }): Promise<{ kind: string }> => ({ kind: 'owned' })),
  };
});

const gitWorktreeMocks = vi.hoisted(() => ({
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
  // The real function runs the optional last argument under the launch lock, right before it terminates the provider, and then the cleanup.
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>, beforeProviderTermination?: () => Promise<void>) => {
    await beforeProviderTermination?.();
    return cleanup();
  }),
  observeWorkerLaunchProvider: vi.fn(async (_attempt: unknown, _deadlineAt?: number): Promise<'alive' | 'dead' | 'unknown'> => 'unknown'),
}));

vi.mock('../../cli/tmux-utils.js', () => ({
  tmuxExec: tmuxUtilsMocks.tmuxExec,
  tmuxSpawn: tmuxUtilsMocks.tmuxSpawn,
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  assertSandboxAllowsWorktreeFlow: vi.fn(),
  buildAcpWorkerLaunchDescriptor: (await importOriginal<typeof import('../model-contract.js')>()).buildAcpWorkerLaunchDescriptor,
  buildWorkerArgv: modelContractMocks.buildWorkerArgv,
  clearResolvedPathCache: modelContractMocks.clearResolvedPathCache,
  resolveValidatedBinaryPath: modelContractMocks.resolveValidatedBinaryPath,
  getWorkerEnv: modelContractMocks.getWorkerEnv,
  withPrFlowEnv: (await importOriginal<typeof import('../model-contract.js')>()).withPrFlowEnv,
  hostLaunchBinary: (await importOriginal<typeof import('../model-contract.js')>()).hostLaunchBinary,
  readGuardDecision: (await importOriginal<typeof import('../model-contract.js')>()).readGuardDecision,
  recordableLaunchEnv: (await importOriginal<typeof import('../model-contract.js')>()).recordableLaunchEnv,
  isPromptModeAgent: (await importOriginal<typeof import('../model-contract.js')>()).isPromptModeAgent,
  removeWorkerContainer: (await importOriginal<typeof import('../model-contract.js')>()).removeWorkerContainer,
  resolveClaudeWorkerModel: modelContractMocks.resolveClaudeWorkerModel,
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
  teamReturnTasksOfReleasedWorker: teamOpsMocks.teamReturnTasksOfReleasedWorker,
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
  ensureWorkerWorktree: gitWorktreeMocks.ensureWorkerWorktree,
  installWorktreeRootAgents: gitWorktreeMocks.installWorktreeRootAgents,
  removeWorkerWorktree: gitWorktreeMocks.removeWorkerWorktree,
  restoreWorktreeRootAgents: gitWorktreeMocks.restoreWorktreeRootAgents,
  checkWorkerWorktreeRemovalSafety: gitWorktreeMocks.checkWorkerWorktreeRemovalSafety,
  prepareWorkerWorktreeForRemoval: gitWorktreeMocks.prepareWorkerWorktreeForRemoval,
}));

vi.mock('../../config/loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/loader.js')>();
  return {
    ...actual,
    loadConfig: () => ({} as PluginConfig),
  };
});

vi.mock('../runtime-owner-client.js', () => ({ resolveRuntimeCliPath: () => '/runtime-cli.js' }));
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...workerLaunchMocks,
  // The guard environment (external-push-guard.ts) builds the worker env with the real function.
  buildProviderEnvironment: (await importOriginal<typeof import('../worker-launch-ack.js')>()).buildProviderEnvironment,
}));

import { scaleDown, scaleUp } from '../scaling.js';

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

describe('remote workers in scale-down and scale-up', () => {
  let cwd: string;
  let config: TeamConfig;
  let previousStateDir: string | undefined;

  function makeConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
    const base: TeamConfig = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
      worker_launch_mode: 'interactive',
      worker_count: 1,
      max_workers: 20,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'claude',
        assigned_tasks: [],
        pane_id: '%1',
        worker_cli: 'claude',
        launch_attempt_id: 'attempt-worker-1',
        launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR,
      }],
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

  function worktreePath(): string {
    return join(resolve(cwd), '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
  }

  /**
   * Two workers of a Herdr team: worker-2 is the one the scale down removes, with its own local worktree.
   * The Herdr fixture is the one the scale-down tests of scaling.test.ts use to reach the cleanup of a worker.
   */
  function twoWorkerConfig(worker2: Partial<WorkerInfo> = {}): TeamConfig {
    return makeConfig({
      state_revision: 4,
      tmux_session: 'herdr:w1',
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: 'w1:p1' },
        {
          name: 'worker-2',
          index: 2,
          role: 'claude',
          assigned_tasks: [],
          pane_id: 'w1:p2',
          worker_cli: 'claude',
          launch_attempt_id: 'attempt-2',
          launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR,
          worktree_path: worktreePath(),
          worktree_created: true,
          worktree_branch: 'omc/demo-team/worker-2',
          ...worker2,
        },
      ],
    });
  }

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-scaling-')));
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(cwd, '.omc-state');
    vi.clearAllMocks();
    processIdentityMocks.currentProcessStartIdentity.mockImplementation((pid = process.pid) => currentPlatformProcessIdentity(pid));
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(false);

    monitorMocks.withScalingLock.mockImplementation(async (
      _teamName: string,
      _leaderCwd: string,
      fn: () => Promise<unknown>,
    ) => fn());
    monitorMocks.saveTeamConfig.mockImplementation(async (nextConfig: TeamConfig) => {
      config = nextConfig;
    });

    teamOpsMocks.teamReadConfig.mockImplementation(async () => config);
    monitorMocks.migrateTeamConfigRevision.mockImplementation(async () => ({ config, stateRevision: config.state_revision ?? 0 }));
    monitorMocks.readRevisionedTeamConfig.mockImplementation(async () => ({ config, stateRevision: config.state_revision ?? 0 }));
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = nextConfig;
      return true;
    });
    teamOpsMocks.teamWriteWorkerIdentity.mockResolvedValue(undefined);
    teamOpsMocks.teamAppendEvent.mockResolvedValue(undefined);

    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude']);
    modelContractMocks.getWorkerEnv.mockImplementation((teamName: string, workerName: string, agentType: string) => ({
      OMC_TEAM_WORKER: `${teamName}/${workerName}`,
      OMC_TEAM_NAME: teamName,
      OMC_WORKER_AGENT_TYPE: agentType,
    }));

    tmuxUtilsMocks.tmuxSpawn.mockImplementation((args: string[]) => {
      if (args[0] === 'display-message' && args.includes('#{session_name}:#{window_index}')) {
        return { status: 0, stdout: 'demo-session:0\n', stderr: '' };
      }
      if (args[0] === 'display-message' && args.includes('#{session_name}')) {
        return { status: 0, stdout: 'demo-session\n', stderr: '' };
      }
      if (args[0] === 'split-window') {
        return { status: 0, stdout: '%12\n', stderr: '' };
      }
      if (args[0] === 'display-message' && args.includes('#{pane_pid}')) {
        return { status: 0, stdout: '4321\n', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    tmuxSessionMocks.waitForPaneReady.mockResolvedValue(undefined);
    remoteLaunchMocks.finalizeRemoteWorker.mockReset();
    remoteLaunchMocks.finalizeRemoteWorker.mockResolvedValue({ outcome: 'removed', warnings: [] });
    config = makeConfig();
    await activateFixtureInstance('demo-team', cwd);
  });

  afterEach(() => {
    if (cwd) removeWithPushGuards(cwd);
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  it.each(['codex@build', 'claude@build:/srv/app'])('refuses to add the remote worker %s to a running team before any reservation', async (agentType) => {
    const result = await scaleUp('demo-team', 1, agentType, TASKS, cwd, SCALE_ENV);

    expect(result).toEqual({ ok: false, error: 'Remote workers can be added only when the team starts.' });
    expect(monitorMocks.withScalingLock).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.ensureWorkerWorktree).not.toHaveBeenCalled();
  });

  it('finalizes a remote worker once, before its local worktree is removed', async () => {
    config = twoWorkerConfig({ remote: REMOTE });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
    expect(remoteLaunchMocks.finalizeRemoteWorker).toHaveBeenCalledTimes(1);
    expect(remoteLaunchMocks.finalizeRemoteWorker).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'worker-2', remote: REMOTE }),
      { teamName: 'demo-team', cwd: resolve(cwd) },
    );
    expect(remoteLaunchMocks.finalizeRemoteWorker.mock.invocationCallOrder[0]!).toBeLessThan(
      gitWorktreeMocks.removeWorkerWorktree.mock.invocationCallOrder[0]!,
    );
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
  });

  it('keeps the remote worker in the config and its local copy when the host does not confirm the cleanup', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    mkdirSync(worktreePath(), { recursive: true });
    remoteLaunchMocks.finalizeRemoteWorker.mockRejectedValueOnce(
      new Error('worker_remote_cleanup_failed: host build did not answer'),
    );

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

    expect(result).toEqual({ ok: false, error: 'worker_remote_cleanup_failed:worker-2: host build did not answer' });
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(existsSync(worktreePath())).toBe(true);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ phase: 'failed' });
  });

  it('names the worker in the reason when the cleanup fails with an error that carries no code', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    remoteLaunchMocks.finalizeRemoteWorker.mockRejectedValueOnce(new Error('ssh: connect timed out'));

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

    expect(result).toEqual({ ok: false, error: 'worker_remote_cleanup_failed:worker-2: ssh: connect timed out' });
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('releases a remote worker with force when the host has no copy of it, warns, and removes the local copy', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    mkdirSync(worktreePath(), { recursive: true });
    remoteLaunchMocks.finalizeRemoteWorker.mockRejectedValueOnce(
      new RemoteError('worker_unknown_to_host', `worker_remote_cleanup_failed: ${UNKNOWN_COPY}`),
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
      expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
        `worker-2 @build: worker_remote_cleanup_failed: ${UNKNOWN_COPY} The worker is released without checking that copy.`,
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('refuses without force when the host has no copy of the remote worker, and advises --force', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    mkdirSync(worktreePath(), { recursive: true });
    remoteLaunchMocks.finalizeRemoteWorker.mockRejectedValueOnce(
      new RemoteError('worker_unknown_to_host', `worker_remote_cleanup_failed: ${UNKNOWN_COPY}`),
    );

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 0 }, SCALE_ENV);

    expect(result).toEqual({
      ok: false,
      error: `worker_remote_cleanup_failed:worker-2: ${UNKNOWN_COPY} Add --force to release the worker without checking that copy.`,
    });
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(existsSync(worktreePath())).toBe(true);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ phase: 'failed' });
  });

  it('keeps the remote worker with force when the host does not confirm the cleanup, and gives no --force advice', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    mkdirSync(worktreePath(), { recursive: true });
    remoteLaunchMocks.finalizeRemoteWorker.mockRejectedValueOnce(
      new RemoteError('host_unconfirmed', 'worker_remote_cleanup_failed: build did not confirm the removal of the worker'),
    );

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

    expect(result).toEqual({
      ok: false,
      error: 'worker_remote_cleanup_failed:worker-2: build did not confirm the removal of the worker',
    });
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(existsSync(worktreePath())).toBe(true);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ phase: 'failed' });
  });

  const keptCases: ReadonlyArray<[string, RemoteFinalizeResult, string]> = [
    [
      'a dirty copy',
      { outcome: 'kept', reason: 'dirty', path: '/work/kept/worker-2', warnings: [] },
      'Unsaved work was kept on build: /work/kept/worker-2 (dirty: the copy has uncommitted changes)\n',
    ],
    [
      'a copy with a file the leader refused',
      { outcome: 'kept', reason: 'files_not_sent', path: '/work/kept/worker-2', warnings: [] },
      'Unsaved work was kept on build: /work/kept/worker-2 (files_not_sent: the leader or the host refused a verdict or a file under files/out)\n',
    ],
    [
      'a copy kept for a reason the leader does not know',
      { outcome: 'kept', reason: 'quota_full', path: '/work/kept/worker-2', warnings: [] },
      'Unsaved work was kept on build: /work/kept/worker-2 (quota_full: see the host)\n',
    ],
    [
      'a copy without a path',
      { outcome: 'kept', reason: 'dirty', warnings: [] },
      'Unsaved work was kept on build: path not reported (dirty: the copy has uncommitted changes)\n',
    ],
    [
      'a copy without a reason',
      { outcome: 'kept', path: '/work/kept/worker-2', warnings: [] },
      'Unsaved work was kept on build: /work/kept/worker-2 (reason not reported)\n',
    ],
  ];

  it.each(keptCases)('removes the local copy of a remote worker with %s on its host, and says where that work is and why', async (_case, finalized, line) => {
    config = twoWorkerConfig({ remote: REMOTE });
    remoteLaunchMocks.finalizeRemoteWorker.mockResolvedValueOnce(finalized);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
      expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(line);
    } finally {
      stderr.mockRestore();
    }
  });

  it('prints the warnings of a remote worker with its name and its host', async () => {
    config = twoWorkerConfig({ remote: REMOTE });
    remoteLaunchMocks.finalizeRemoteWorker.mockResolvedValueOnce({
      outcome: 'missing',
      warnings: ['the host does not know this worker under the current grant'],
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
        'worker-2 @build: the host does not know this worker under the current grant',
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it('scales a local worker down without finalizing anything on a host', async () => {
    config = twoWorkerConfig();

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true }, SCALE_ENV);

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
    expect(remoteLaunchMocks.finalizeRemoteWorker).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
  });
});
