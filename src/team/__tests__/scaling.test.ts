import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'path';
import { homedir, tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';
import { absPath, teamStateRoot, TeamPaths } from '../state-paths.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import type { TmuxServerIdentity } from '../types.js';
import type { PluginConfig } from '../../shared/types.js';
import type { PaneProcessTree, PaneTreeTermination } from '../tmux-session.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';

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

function currentPlatformProcessIdentity(pid: number): string {
  if (process.platform === 'linux') return `linux:${pid}`;
  if (process.platform === 'win32') return `win32:${pid}`;
  if (process.platform === 'darwin') return `darwin:${pid}:0`;
  return `${process.platform}:identity-${pid}`;
}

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
    spawnOwnedWorkerInPane: vi.fn(async (_session: string, ownership: { paneId: string }, config: { provider: string; instanceId?: string; teamName: string; workerName: string; launchStateCwd?: string }) => ({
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
    // The proof that a pane is still a pane of the team's provider target, asked before a pane tree is read; owned unless a test says otherwise.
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

const loaderMocks = vi.hoisted(() => ({
  // A test sets this to replace the plugin config that scaleUp loads; undefined keeps the empty default config.
  pluginConfig: undefined as PluginConfig | undefined,
  // A test sets this to make the config read throw.
  loadError: undefined as Error | undefined,
  // The working directory of each config read.
  loadedFrom: [] as Array<string | undefined>,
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
    loadConfig: (workingDirectory?: string) => {
      loaderMocks.loadedFrom.push(workingDirectory);
      if (loaderMocks.loadError) throw loaderMocks.loadError;
      return loaderMocks.pluginConfig ?? ({} as PluginConfig);
    },
  };
});

vi.mock('../runtime-owner-client.js', () => ({ resolveRuntimeCliPath: () => '/runtime-cli.js' }));
// The switch that decides whether a save that failed stops the scale down: the real one unless a test sets it.
const paneTreeSwitchMocks = vi.hoisted(() => ({ captureRequired: null as boolean | null }));
vi.mock('../pane-tree-switch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pane-tree-switch.js')>();
  return {
    ...actual,
    paneTreeCaptureRequired: (env?: NodeJS.ProcessEnv) => paneTreeSwitchMocks.captureRequired ?? actual.paneTreeCaptureRequired(env),
  };
});
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...workerLaunchMocks,
  // The guard environment (external-push-guard.ts) builds the worker env with the real function.
  buildProviderEnvironment: (await importOriginal<typeof import('../worker-launch-ack.js')>()).buildProviderEnvironment,
}));

import { containerNameFor } from '../container-launch.js';
import { scaleDown, scaleUp } from '../scaling.js';
import type { TeamConfig, TeamScaleDownAttempt, TeamScaleUpAttempt, TeamSleepState } from '../types.js';

const TEAM_INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const SLEEP_STATE: TeamSleepState = {
  phase: 'asleep',
  reason: 'user',
  owner: { pid: 4321, process_started_at: 'linux:4321' },
  requested_at: '2026-12-31T07:00:00.000Z',
  updated_at: '2026-12-31T07:00:00.000Z',
};
const FIXTURE_LAUNCH_DESCRIPTOR = {
  schema_version: 1 as const,
  provider: 'claude' as const,
  model: null,
  binary: '/usr/bin/claude',
  args: [] as string[],
};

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

describe('scaleUp duplicate worker guard', () => {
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

  function setActiveScaleUpFence(
    pid: number,
    processStartedAt: string,
    phase: TeamScaleUpAttempt['phase'] = 'reserved',
  ): void {
    config.active_scale_up = {
      operation_id: 'abandoned-scale-up', phase, pid, instance_id: TEAM_INSTANCE_ID, process_started_at: processStartedAt,
      state_revision: config.state_revision ?? 0, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
  }

  beforeEach(async () => {
    cwd = await mkdtemp(join(homedir(), 'omc-scaling-duplicate-'));
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(await realpath(cwd), '.omc-state');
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
    tmuxSessionMocks.getOwnedWorkerLiveness.mockImplementation(async (ownership: {
      provider: string;
      tmuxServerIdentity?: TmuxServerIdentity;
      paneId: string;
    }) => {
      if (ownership.provider === 'tmux' && !ownership.tmuxServerIdentity) return 'unknown';
      return tmuxSessionMocks.getWorkerLiveness(ownership.paneId);
    });
    tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockImplementation(async (input: {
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
    });
    tmuxSessionMocks.splitTeamWorkerPaneWithEvidence.mockImplementation(async (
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
    });
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementation(async (input: {
      paneId: string;
      providerTarget: string;
      leaderPaneId: string;
      provider?: 'tmux' | 'cmux';
      tmuxServerIdentity?: TmuxServerIdentity;
    }) => ({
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
          ? { tmuxServerIdentity: input.tmuxServerIdentity ?? tmuxSessionMocks.tmuxServerIdentity }
          : {}),
      },
    }));
    tmuxSessionMocks.waitForPaneReady.mockResolvedValue(undefined);
    config = makeConfig();
    await activateFixtureInstance('demo-team', cwd);
  });

  afterEach(() => {
    if (cwd) removeWithPushGuards(cwd);
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
  });

  it('skips past colliding worker names when next_worker_index is stale without touching real tmux', async () => {
    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2, nextWorkerIndex: 3 });
    expect(config.next_worker_index).toBe(3);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(tmuxUtilsMocks.tmuxSpawn).toHaveBeenCalledWith([
      'split-window', '-v', '-t', '%1', '-d', '-P', '-F', '#{pane_id}', '-c', resolve(cwd),
    ]);
  });

  it('refuses a multi-repository team under a container backend before it reserves a worker', async () => {
    config = makeConfig({ state_revision: 4, worktree_mode: 'detached', workspace_repos: [{ name: 'backend', repo_root: cwd }] });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_EXECUTION_BACKEND: 'docker' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'workspace_repos_unsupported' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('refuses a worker whose push guard needs git 2.31 before it splits a pane', async () => {
    // The guard's git check runs `git version` from PATH; a fake git 2.30 in <cwd>/bin goes first, and PATH is restored after the test.
    const previousPath = process.env.PATH;
    process.env.PATH = `${join(cwd, 'bin')}${delimiter}${previousPath ?? ''}`;
    onTestFinished(() => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    });
    await mkdir(join(cwd, 'bin'), { recursive: true });
    const fakeGit = join(cwd, 'bin', 'git');
    await writeFile(fakeGit, '#!/bin/sh\necho "git version 2.30.2"\n', 'utf-8');
    await chmod(fakeGit, 0o755);
    config = makeConfig({ agent_type: 'codex', next_worker_index: 2 });

    const result = await scaleUp('demo-team', 1, 'codex', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('git 2.31 or newer is required');
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  describe('ACP transport of a scaled-up worker', () => {
    const tasks = [{ subject: 'demo', description: 'demo task' }];

    function spawnedLaunch(): { launchArgs: string[]; launchBinary: string; envVars: Record<string, string> } {
      return tmuxSessionMocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as unknown as {
        launchArgs: string[];
        launchBinary: string;
        envVars: Record<string, string>;
      };
    }

    function workerTwo(): TeamConfig['workers'][number] | undefined {
      return config.workers.find((worker) => worker.name === 'worker-2');
    }

    it('launches an ACP worker through the runtime CLI and marks its environment', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_ACP: 'gemini' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const launch = spawnedLaunch();
      expect(launch.launchBinary).toBe(process.execPath);
      expect(launch.launchArgs[0]).toBe('/runtime-cli.js');
      expect(launch.launchArgs).toEqual(expect.arrayContaining(['--acp-worker', '--provider', 'gemini']));
      expect(launch.envVars.OMC_TEAM_WORKER_TRANSPORT).toBe('acp');
      expect(workerTwo()?.launch_descriptor).toMatchObject({ provider: 'gemini', transport: 'acp' });
    });

    it('sends no command into the pane of an ACP worker', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_ACP: 'gemini' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['send-keys']));
    });

    it('keeps a native worker and its environment unchanged without OMC_TEAM_ACP', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const launch = spawnedLaunch();
      expect(launch.launchArgs).not.toContain('--acp-worker');
      expect(launch.envVars).not.toHaveProperty('OMC_TEAM_WORKER_TRANSPORT');
      expect(workerTwo()?.launch_descriptor).not.toHaveProperty('transport');
    });

    it('runs a refused ACP worker natively when its launch needs the worker screen', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_ACP: 'gemini', OMC_SANDBOX_MODE: 'workspace-write' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const launch = spawnedLaunch();
      expect(launch.launchArgs).not.toContain('--acp-worker');
      expect(launch.envVars).not.toHaveProperty('OMC_TEAM_WORKER_TRANSPORT');
    });

    it('writes the overlay of a scaled-up ACP worker with its task and the ACP answer protocol', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_ACP: 'gemini' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const overlay = await readFile(join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-2', 'AGENTS.md'), 'utf-8');
      expect(overlay).toContain('- **Task 1**: demo');
      expect(overlay).toContain('The answer arrives as a mailbox message in this session.');
      expect(overlay).not.toContain('every 30 seconds');
    });

    it('refuses an unknown OMC_TEAM_ACP value before any worker is reserved or launched', async () => {
      const result = await scaleUp('demo-team', 1, 'gemini', tasks, cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_ACP: 'claude' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Invalid OMC_TEAM_ACP value "claude"') });
      expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
      expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalled();
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    });
  });

  it('preserves a task created while scale-up is spawning its worker', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    tmuxSessionMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _session: string,
      ownership: { paneId: string },
      launchConfig: { teamName: string; workerName: string; provider: string; instanceId?: string },
    ) => {
      const nextRevision = (config.state_revision ?? 0) + 1;
      config = {
        ...config,
        next_task_id: (config.next_task_id ?? 2) + 1,
        state_revision: nextRevision,
        ...(config.active_scale_up
          ? { active_scale_up: { ...config.active_scale_up, state_revision: nextRevision } }
          : {}),
      };
      return {
        ownership,
        provider: launchConfig.provider,
        attempt: {
          attempt_id: `attempt-${ownership.paneId}`,
          instance_id: launchConfig.instanceId,
          currentPath: '/tmp/current',
          decisionPath: '/tmp/decision',
          startedPath: '/tmp/started',
        },
      };
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(config.next_task_id).toBe(3);
    expect(config.workers).toEqual([
      expect.objectContaining({ name: 'worker-1' }),
      expect.objectContaining({ name: 'worker-2', pane_id: '%12', operational_state: 'active' }),
    ]);
    expect(config.active_scale_up).toBeUndefined();
  });

  it.each<{ change: string; competing: (current: TeamConfig) => Partial<TeamConfig> }>([
    { change: 'a shutdown', competing: () => ({ lifecycle_state: 'shutting_down' }) },
    {
      change: 'another scale-up operation',
      competing: (current) => ({ active_scale_up: { ...current.active_scale_up!, operation_id: 'other-scale-up' } }),
    },
    {
      change: 'a failed phase of its own fence',
      competing: (current) => ({ active_scale_up: { ...current.active_scale_up!, phase: 'failed' } }),
    },
    { change: 'a removed fence', competing: () => ({ active_scale_up: undefined }) },
    { change: 'another team instance', competing: () => ({ instance_id: '99999999-9999-4999-8999-999999999999' }) },
  ])('does not commit a scale-up over $change that took the config revision', async ({ competing }) => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    let taken: TeamConfig | undefined;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      // The other change lands right before the scale-up saves its started worker.
      if (!taken && nextConfig.workers.some((worker) => worker.name === 'worker-2' && worker.operational_state === 'active')) {
        taken = { ...config, next_task_id: 7, state_revision: (config.state_revision ?? 0) + 1, ...competing(config) };
        config = taken;
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = nextConfig;
      return true;
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('config commit lost its revision');
    expect(taken).toBeDefined();
    expect(config.workers.some((worker) => worker.name === 'worker-2' && worker.operational_state === 'active')).toBe(false);
    expect(config.next_task_id).toBe(7);
    expect(config.lifecycle_state).toBe(taken!.lifecycle_state);
    expect(config.instance_id).toBe(taken!.instance_id);
    if (taken!.active_scale_up?.operation_id === 'other-scale-up') {
      expect(config.active_scale_up).toEqual(taken!.active_scale_up);
    }
  });

  it('retires a failed scale-up worker when a task is created right before the retire save', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValueOnce(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    let injected = false;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      // Only the retire save drops a worker that the stored config still holds.
      if (!injected && config.workers.some((worker) => worker.name === 'worker-2')
        && !nextConfig.workers.some((worker) => worker.name === 'worker-2')) {
        injected = true;
        config = { ...config, next_task_id: 7, state_revision: (config.state_revision ?? 0) + 1 };
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      // Store a copy: the rollback edits its own in-memory config while it runs.
      config = structuredClone(nextConfig);
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(injected).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('scale_up_reservation_retire_failed');
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(config.next_task_id).toBe(7);
    expect(config.active_scale_up).toBeUndefined();
  });

  it('retires a failed scale-up worker when the read after a lost save fails, and retries a lost fence release', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValueOnce(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    let retireLost = false;
    let releaseLost = false;
    let failRead = false;
    monitorMocks.readRevisionedTeamConfig.mockImplementation(async () => {
      if (failRead) {
        failRead = false;
        throw new Error('config read unavailable');
      }
      return { config, stateRevision: config.state_revision ?? 0 };
    });
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      const has = (value: TeamConfig) => value.workers.some((worker) => worker.name === 'worker-2');
      const retires = has(config) && !has(nextConfig);
      const releases = !!config.active_scale_up && !nextConfig.active_scale_up;
      if ((retires && !retireLost) || (releases && !releaseLost)) {
        if (retires) retireLost = failRead = true;
        else releaseLost = true;
        config = { ...config, next_task_id: (config.next_task_id ?? 2) + 1, state_revision: (config.state_revision ?? 0) + 1 };
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = structuredClone(nextConfig);
      return true;
    });
    const before = config.next_task_id ?? 2;

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect({ retireLost, releaseLost, failRead }).toEqual({ retireLost: true, releaseLost: true, failRead: false });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('rollback incomplete');
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(config.next_task_id).toBe(before + 2);
    expect(config.active_scale_up).toBeUndefined();
  });

  it.each(['retire save', 'read after a lost retire save'])('reports a failed scale-up worker once when every %s fails', async (step) => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValueOnce(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    let lost = 0;
    let failReads = 0;
    monitorMocks.readRevisionedTeamConfig.mockImplementation(async () => {
      if (failReads > 0) {
        failReads -= 1;
        throw new Error('config read unavailable');
      }
      return { config, stateRevision: config.state_revision ?? 0 };
    });
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if (config.workers.some((worker) => worker.name === 'worker-2') && !nextConfig.workers.some((worker) => worker.name === 'worker-2')) {
        lost += 1;
        if (step !== 'retire save') failReads = 2;
        config = { ...config, state_revision: (config.state_revision ?? 0) + 1 };
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = structuredClone(nextConfig);
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(lost).toBe(step === 'retire save' ? 3 : 1);
    expect(result.ok ? [] : result.error.match(/scale_up_reservation_retire_failed/g)).toEqual(['scale_up_reservation_retire_failed']);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_up).toMatchObject({ phase: 'failed' });
  });

  it('does not retire a failed scale-up worker over another fence that took the reservation before the retire save', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValueOnce(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    let injected = false;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if (!injected && config.workers.some((worker) => worker.name === 'worker-2')
        && !nextConfig.workers.some((worker) => worker.name === 'worker-2')) {
        injected = true;
        const nextRevision = (config.state_revision ?? 0) + 1;
        config = {
          ...config,
          next_task_id: 7,
          state_revision: nextRevision,
          active_scale_up: { ...config.active_scale_up!, operation_id: 'other-scale-up', state_revision: nextRevision },
        };
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      // Store a copy: the rollback edits its own in-memory config while it runs.
      config = structuredClone(nextConfig);
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(injected).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('scale_up_reservation_fence_lost');
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_up).toMatchObject({ operation_id: 'other-scale-up' });
  });

  it('keeps a task created right before the reservation moves to effects', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    let injected = false;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      // The reserved -> effects transition is the only save that moves a stored reservation to effects before worker-2 exists.
      if (!injected && nextConfig.active_scale_up?.phase === 'effects' && config.active_scale_up?.phase === 'reserved') {
        injected = true;
        const nextRevision = (config.state_revision ?? 0) + 1;
        config = {
          ...config,
          next_task_id: 7,
          state_revision: nextRevision,
          active_scale_up: { ...config.active_scale_up!, state_revision: nextRevision },
        };
      }
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = nextConfig;
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(injected).toBe(true);
    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(config.next_task_id).toBe(7);
    expect(config.active_scale_up).toBeUndefined();
  });

  it('a reserved -> effects write that is stored before its call throws is kept: the scale up goes on', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    let thrown = false;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      const reservedToEffects = !thrown
        && config.active_scale_up?.phase === 'reserved'
        && nextConfig.active_scale_up?.phase === 'effects';
      config = nextConfig;
      if (reservedToEffects) {
        thrown = true;
        throw new Error('write stored, then the call failed');
      }
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(thrown).toBe(true);
    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(config.active_scale_up).toBeUndefined();
  });

  it('starts a scaled-up worker in the leader directory when scale-up runs from the repository root', async () => {
    execFileSync('git', ['init'], { cwd, stdio: 'pipe' });
    // beforeEach seeded the instance while cwd was not a repository, under the non-git state root.
    // git init moves the workspace to its project identity, so the fixture must be seeded there.
    await activateFixtureInstance('demo-team', cwd);
    const pkg = join(cwd, 'pkg');
    await mkdir(pkg, { recursive: true });
    const pkgReal = await realpath(pkg);
    config = makeConfig({ leader_cwd: pkgReal });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2, nextWorkerIndex: 3 });
    expect(tmuxUtilsMocks.tmuxSpawn).toHaveBeenCalledWith([
      'split-window', '-v', '-t', '%1', '-d', '-P', '-F', '#{pane_id}', '-c', pkgReal,
    ]);
    expect(existsSync(join(pkgReal, '.omc'))).toBe(false);
  });

  it('requires the immutable instance authority before scale-up effects', async () => {
    config = makeConfig({ instance_id: undefined });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'missing instance authority' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toEqual({ ok: false, error: 'team_instance_authority_missing' });
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1']);
  });

  it('preserves every pending launch resource after receipt cleanup is unverified', async () => {
    config.worktree_mode = 'named';
    const worktreePath = join(cwd, 'pending-worker-worktree');
    const receiptAttemptId = 'attempt-rejected-after-receipt';
    await mkdir(worktreePath, { recursive: true });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValueOnce({
      path: worktreePath,
      branch: 'omc-team/demo-team/worker-2',
      workerName: 'worker-2',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('unknown');
    tmuxSessionMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _session: string,
      ownership: { paneId: string },
      launchConfig: { launchStateCwd?: string; teamName: string; workerName: string },
    ) => {
      const receiptRoot = absPath(launchConfig.launchStateCwd ?? cwd, TeamPaths.workerLaunchAttemptRoot(
        launchConfig.teamName,
        launchConfig.workerName,
        receiptAttemptId,
      ));
      await mkdir(receiptRoot, { recursive: true });
      await writeFile(join(receiptRoot, 'expected.json'), JSON.stringify({
        schema_version: 1,
        attempt_id: receiptAttemptId,
        nonce: 'receipt-boundary',
        instance_id: TEAM_INSTANCE_ID,
        team_name: launchConfig.teamName,
        worker_name: launchConfig.workerName,
        pane_id: ownership.paneId,
        provider: 'claude',
        created_at: new Date().toISOString(),
      }));
      throw new Error(`worker_launch_cleanup_unverified:${launchConfig.workerName}:${ownership.paneId}`);
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'receipt boundary', owner: 'worker-2' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    const receiptRoot = absPath(cwd, TeamPaths.workerLaunchAttemptRoot('demo-team', 'worker-2', receiptAttemptId));
    const workerDir = absPath(cwd, TeamPaths.workerDir('demo-team', 'worker-2'));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('rollback incomplete') });
    expect(gitWorktreeMocks.ensureWorkerWorktree).toHaveBeenCalledWith(
      'demo-team', 'worker-2', expect.any(String), { mode: 'named', requireCleanLeader: true },
    );
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(workerDir)).toBe(true);
    expect(existsSync(receiptRoot)).toBe(true);
    expect(config.workers).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'worker-2', operational_state: 'starting', worktree_path: worktreePath }),
    ]));
    expect(config.active_scale_up).toMatchObject({
      phase: 'failed',
      instance_id: TEAM_INSTANCE_ID,
    });
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(
      expect.stringContaining('scaling-rollback'),
      expect.stringContaining('provider_launch_authority_unavailable'),
    );
  });

  it('keeps a valid same-instance reservation through scale-up launch', async () => {
    const binding = createTeamInstanceBinding({ teamName: 'demo-team', cwd, instanceId: TEAM_INSTANCE_ID });
    const reservation = JSON.parse(await readFile(
      absPath(binding.cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, binding.team_name)),
      'utf8',
    )) as { phase: string; instance_id: string };
    expect(reservation).toMatchObject({ phase: 'active', instance_id: TEAM_INSTANCE_ID });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'same instance' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'demo-session:0',
      expect.anything(),
      expect.objectContaining({ instanceId: TEAM_INSTANCE_ID }),
    );
  });

  it.each(['claude', 'codex', 'gemini', 'antigravity', 'grok', 'cursor'] as const)(
    'passes the shared default model through unrouted scale-up for %s', async (provider) => {
      config = makeConfig({ agent_type: provider, next_worker_index: 2 });
      const model = `${provider}-default-model`;
      modelContractMocks.resolveDefaultWorkerModel.mockReturnValue(model);
      modelContractMocks.buildWorkerArgv.mockImplementation((_agentType: string, options: { model?: string }) => [
        `/usr/bin/${provider}`, ...(options.model ? ['--model', options.model] : []),
      ]);

      const result = await scaleUp('demo-team', 1, provider, [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      expect(modelContractMocks.resolveDefaultWorkerModel).toHaveBeenCalledWith(provider, expect.anything(), undefined);
      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(provider, expect.objectContaining({ model }));
    }, 30000);

  it('keeps the active scale-up fence revision aligned through normal worker reservation and commit', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    const snapshots: TeamConfig[] = [];
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      if (nextConfig.active_scale_up?.state_revision !== undefined
        && nextConfig.active_scale_up.state_revision !== nextConfig.state_revision) {
        throw new Error('invalid_persisted_state');
      }
      snapshots.push(structuredClone(nextConfig));
      config = nextConfig;
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2, nextWorkerIndex: 3 });
    expect(snapshots.some(snapshot => snapshot.workers.some(worker => worker.name === 'worker-2'
      && worker.operational_state === 'starting'))).toBe(true);
    expect(snapshots.some(snapshot => snapshot.workers.some(worker => worker.name === 'worker-2'
      && worker.operational_state === 'active'))).toBe(true);
    expect(snapshots.filter(snapshot => snapshot.active_scale_up).every(snapshot =>
      snapshot.active_scale_up?.state_revision === snapshot.state_revision)).toBe(true);
    expect(snapshots.at(-1)?.active_scale_up).toBeUndefined();
  });

  it.each(['shutting_down', 'stopped'] as const)('rejects scale-up while team lifecycle is %s', async lifecycleState => {
    config = makeConfig({ state_revision: 4, lifecycle_state: lifecycleState, next_worker_index: 2 });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
  });

  it('reclaims a complete positively dead scale-up fence before worker effects', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    const abandonedPid = 812_345;
    const abandonedStart = currentPlatformProcessIdentity(abandonedPid);
    setActiveScaleUpFence(abandonedPid, abandonedStart);
    processIdentityMocks.isProcessIdentityDead.mockImplementation((fence: { pid: number; process_started_at: string }) =>
      fence.pid === abandonedPid && fence.process_started_at === abandonedStart);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect(processIdentityMocks.isProcessIdentityDead).toHaveBeenCalledWith(expect.objectContaining({
      pid: abandonedPid, process_started_at: abandonedStart,
    }));
    const reclamation = monitorMocks.saveTeamConfigAtRevision.mock.calls[0]?.[0] as TeamConfig & { active_scale_up?: { operation_id: string } };
    expect(reclamation.active_scale_up?.operation_id).not.toBe('abandoned-scale-up');
    const splitCall = tmuxUtilsMocks.tmuxSpawn.mock.calls.findIndex(([args]) => args[0] === 'split-window');
    expect(monitorMocks.saveTeamConfigAtRevision.mock.invocationCallOrder[0]).toBeLessThan(
      tmuxUtilsMocks.tmuxSpawn.mock.invocationCallOrder[splitCall]!,
    );
  });

  it('keeps a positively dead effects attempt fenced without touching attributable worker resources', async () => {
    const abandonedPid = 812_350;
    config = makeConfig({ state_revision: 4, worker_count: 2, next_worker_index: 3, worktree_mode: 'disabled', workers: [
      { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1', operational_state: 'active' },
      { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%abandoned', operational_state: 'starting' },
    ] });
    setActiveScaleUpFence(abandonedPid, currentPlatformProcessIdentity(abandonedPid), 'effects');
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(config.active_scale_up).toMatchObject({ operation_id: 'abandoned-scale-up', phase: 'effects' });
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
  });

  it('keeps a positively dead failed scale-up attempt fenced without starting effects', async () => {
    const abandonedPid = 812_351;
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    setActiveScaleUpFence(abandonedPid, currentPlatformProcessIdentity(abandonedPid), 'failed');
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(config.active_scale_up).toMatchObject({ operation_id: 'abandoned-scale-up', phase: 'failed' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalled();
  });

  it('starts a scale-up over the draining scale-down of a dead owner', async () => {
    const deadPid = 812_360;
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled', active_scale_down: {
      operation_id: 'dead-draining', phase: 'draining', instance_id: TEAM_INSTANCE_ID, pid: deadPid,
      process_started_at: currentPlatformProcessIdentity(deadPid), workers: [{ name: 'worker-1', pane_id: '%1' }],
      state_revision: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    } });
    processIdentityMocks.isProcessIdentityDead.mockImplementation((fence: { pid: number }) => fence.pid === deadPid);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).not.toEqual({ ok: false, error: 'team_mutation_busy' });
  });

  it('starts a scale-down over the reserved scale-up of a dead owner', async () => {
    const deadPid = 812_361;
    config = makeConfig({ state_revision: 4, worker_count: 2, next_worker_index: 3, workers: [
      { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
      { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
    ] });
    setActiveScaleUpFence(deadPid, currentPlatformProcessIdentity(deadPid));
    processIdentityMocks.isProcessIdentityDead.mockImplementation((fence: { pid: number }) => fence.pid === deadPid);

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).not.toEqual({ ok: false, error: 'team_mutation_busy' });
  });

  it('gives a worker added from a shell without OMC_GIT_NO_PROMPTS the flag the team stored', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled', workers: [
      { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1', launch_env: { OMC_GIT_NO_PROMPTS: '1' } },
    ] });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    const workerEnv = modelContractMocks.getWorkerEnv.mock.calls.find(([, workerName]) => workerName === 'worker-2')?.[3] as NodeJS.ProcessEnv | undefined;
    expect(workerEnv?.OMC_GIT_NO_PROMPTS).toBe('1');
    expect(config.workers.find((worker) => worker.name === 'worker-2')?.launch_env).toMatchObject({ OMC_GIT_NO_PROMPTS: '1' });
  });

  it.each([
    ['live', process.pid, currentPlatformProcessIdentity(process.pid)],
    ['malformed', 812_346, 'not-a-process-start-identity'],
    ['cross-platform', 812_347, process.platform === 'linux' ? 'win32:1' : 'linux:1'],
    ['unknown', 812_348, currentPlatformProcessIdentity(812_348)],
  ] as const)('keeps a %s scale-up fence busy without effects when ownership cannot be proved dead', async (_kind, pid, processStartedAt) => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    setActiveScaleUpFence(pid, processStartedAt);
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(false);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(processIdentityMocks.isProcessIdentityDead).toHaveBeenCalledWith(expect.objectContaining({ pid, process_started_at: processStartedAt }));
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  it('does not start worker effects when the dead-fence reclamation CAS is lost', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    const abandonedPid = 812_349;
    setActiveScaleUpFence(abandonedPid, currentPlatformProcessIdentity(abandonedPid));
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    monitorMocks.saveTeamConfigAtRevision.mockResolvedValueOnce(false);

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  it('normalizes repeated effects-fence CAS exceptions and clears the exact reservation before effects', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    monitorMocks.saveTeamConfigAtRevision
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      // Every attempt to move the reservation to the effects phase loses the revision.
      .mockRejectedValueOnce(new Error('stale_state_revision'))
      .mockRejectedValueOnce(new Error('stale_state_revision'))
      .mockRejectedValueOnce(new Error('stale_state_revision'))
      .mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
        if ((config.state_revision ?? 0) !== expectedRevision) return false;
        config = nextConfig;
        return true;
      });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect((config as TeamConfig & { active_scale_up?: unknown }).active_scale_up).toBeUndefined();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  it('refuses a scale-up of a sleeping team before any fence, worktree, or pane is created', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled', sleep: SLEEP_STATE });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Reason: before the change nothing read the sleep field, so the fence was written and a pane was split for the sleeping team.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
    expect((config as TeamConfig & { active_scale_up?: unknown }).active_scale_up).toBeUndefined();
  });

  it('refuses a scale-up when the sleep begins between the unlocked read and the locked re-read', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    // The first (unlocked) read sees an awake team; the sleep is recorded before the locked re-read.
    let reads = 0;
    monitorMocks.migrateTeamConfigRevision.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        const snapshot = config;
        config = { ...config, state_revision: 5, sleep: SLEEP_STATE };
        return { config: snapshot, stateRevision: 4 };
      }
      return { config, stateRevision: config.state_revision ?? 0 };
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Reason: the locked re-check before the change tested active_recovery and active_scale_down only, so the fence was written here.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect((config as TeamConfig & { active_scale_up?: unknown }).active_scale_up).toBeUndefined();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  it('releases the reservation and splits no pane when the sleep begins after the fence and before effects', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    let saves = 0;
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      config = nextConfig;
      saves += 1;
      // The first save writes the reservation; the sleep is recorded right after it.
      if (saves === 1) config = { ...config, state_revision: (config.state_revision ?? 0) + 1, sleep: SLEEP_STATE };
      return true;
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Reason: the effects step before the change did not read the sleep field, so it went on to split a pane.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect((config as TeamConfig & { active_scale_up?: unknown }).active_scale_up).toBeUndefined();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1']);
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
  });

  it('scales up a team without a sleep field as before', async () => {
    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 2 });
    expect('sleep' in config).toBe(false);
  });

  it('rolls back scale-up effects when manifest projection fails before config commit', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      if (nextConfig.workers.some(worker => worker.name === 'worker-2' && worker.operational_state === 'active')) {
        throw new Error('invalid_persisted_state');
      }
      config = nextConfig;
      return true;
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('config commit lost its revision') });
    expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalledWith(['kill-pane', '-t', '%12'], { stdio: 'pipe' });
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1']);
    expect((config as TeamConfig & { active_scale_up?: unknown }).active_scale_up).toBeUndefined();
  });

  it('retires both active and starting reservations when a later worker fails', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 0, workers: [], next_worker_index: 1,
      leader_pane_id: '%0', worktree_mode: 'disabled' });
    const snapshots: TeamConfig[] = [];
    monitorMocks.saveTeamConfigAtRevision.mockImplementation(async (nextConfig: TeamConfig, expectedRevision: number) => {
      if ((config.state_revision ?? 0) !== expectedRevision) return false;
      snapshots.push(structuredClone(nextConfig));
      config = nextConfig;
      return true;
    });
    teamOpsMocks.teamWriteWorkerIdentity.mockImplementation(async (_teamName: string, workerName: string) => {
      if (workerName === 'worker-2') throw new Error('second identity failed');
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp('demo-team', 2, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    const firstReservation = snapshots.find(snapshot => snapshot.workers.length === 1
      && snapshot.workers[0]?.name === 'worker-1' && snapshot.workers[0].operational_state === 'starting');
    const secondReservation = snapshots.find(snapshot => snapshot.workers.length === 2
      && snapshot.workers[0]?.operational_state === 'active' && snapshot.workers[1]?.operational_state === 'starting');
    expect(firstReservation?.workers).toEqual([expect.objectContaining({ name: 'worker-1', operational_state: 'starting' })]);
    expect(secondReservation?.workers).toEqual([
      expect.objectContaining({ name: 'worker-1', operational_state: 'active' }),
      expect.objectContaining({ name: 'worker-2', operational_state: 'starting' }),
    ]);
    expect(config.workers).toEqual([]);
    expect(config.worker_count).toBe(0);
  });

  it('self-heals across multiple collisions', async () => {
    config = makeConfig({
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      next_worker_index: 1,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 3, nextWorkerIndex: 4 });
    expect(config.next_worker_index).toBe(4);
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2', 'worker-3']);
  });

  it('rejects scale-up that would exceed a configured cap below the hard ceiling (#3744)', async () => {
    config = makeConfig({ max_workers: 2, next_worker_index: 2 });

    const result = await scaleUp('demo-team', 2, 'claude', [
      { subject: 'demo-a', description: 'demo task' },
      { subject: 'demo-b', description: 'demo task' },
    ], cwd, { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'Cannot add 2 workers: would exceed max_workers (1 + 2 > 2)' });
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(tmuxUtilsMocks.tmuxSpawn.mock.calls.some(([args]) => args[0] === 'split-window')).toBe(false);
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
  });

  it('allows legacy session-only tmux_session configs while still validating the session before split-window', async () => {
    config = makeConfig({
      worker_count: 0,
      workers: [],
      next_worker_index: 1,
      leader_pane_id: '%0',
      tmux_session: 'demo-session',
    });
    tmuxUtilsMocks.tmuxSpawn.mockImplementation((args: string[]) => {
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

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1, nextWorkerIndex: 2 });
    expect(tmuxUtilsMocks.tmuxSpawn).toHaveBeenCalledWith([
      'display-message', '-t', '%0', '-p', '#{session_name}',
    ]);
    expect(tmuxUtilsMocks.tmuxSpawn).toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
  });

  it('fails loudly before filesystem/worktree side effects when tmux_session is missing from stale config', async () => {
    config = makeConfig({
      worker_count: 0,
      workers: [],
      next_worker_index: 1,
      leader_pane_id: '%997',
      tmux_session: undefined as unknown as string,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('missing configured tmux_session');
    }
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
    expect(modelContractMocks.buildWorkerArgv).not.toHaveBeenCalled();
  });

  it('fails loudly before split-window when the target pane belongs to another tmux session', async () => {
    config = makeConfig({
      worker_count: 0,
      workers: [],
      next_worker_index: 1,
      leader_pane_id: '%999',
      tmux_session: 'demo-session:0',
    });
    tmuxUtilsMocks.tmuxSpawn.mockImplementation((args: string[]) => {
      if (args[0] === 'display-message' && args.includes('#{session_name}:#{window_index}')) {
        return { status: 0, stdout: 'other-session\n', stderr: '' };
      }
      if (args[0] === 'split-window') {
        throw new Error('split-window must not be called for an untrusted pane target');
      }
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Refusing to split pane %999');
      expect(result.error).toContain('demo-session:0');
    }
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
  });

  it('fails loudly before split-window when the target pane belongs to another window in the configured tmux session', async () => {
    config = makeConfig({
      worker_count: 0,
      workers: [],
      next_worker_index: 1,
      leader_pane_id: '%998',
      tmux_session: 'demo-session:0',
    });
    tmuxUtilsMocks.tmuxSpawn.mockImplementation((args: string[]) => {
      if (args[0] === 'display-message' && args.includes('#{session_name}:#{window_index}')) {
        return { status: 0, stdout: 'demo-session:1\n', stderr: '' };
      }
      if (args[0] === 'split-window') {
        throw new Error('split-window must not be called for a pane in another team window');
      }
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Refusing to split pane %998');
      expect(result.error).toContain('demo-session:0');
    }
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
  });

  describe('team.ops.linkNodeModules', () => {
    beforeEach(() => {
      config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
      gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2'),
        branch: 'worker-2', detached: false, created: true });
      gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
      loaderMocks.loadedFrom.length = 0;
    });

    afterEach(() => {
      loaderMocks.pluginConfig = undefined;
      loaderMocks.loadError = undefined;
    });

    it('reads the team config from the leader directory', async () => {
      await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(loaderMocks.loadedFrom).toContain(resolve(cwd));
    });

    it('does not read the team config when the worktree mode is disabled, even if the read would fail', async () => {
      config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
      loaderMocks.loadError = new Error('invalid team.ops config');

      const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      expect(loaderMocks.loadedFrom).toEqual([]);
    });

    it('scales up without linking when the team config cannot be read, and says why on stderr', async () => {
      loaderMocks.loadError = new Error('invalid team.ops config');
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
          { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

        expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
        expect(gitWorktreeMocks.ensureWorkerWorktree).toHaveBeenCalledTimes(1);
        expect(gitWorktreeMocks.ensureWorkerWorktree.mock.calls[0]?.[3]).not.toHaveProperty('linkNodeModules');
        const linkLines = stderr.mock.calls.map(([chunk]) => String(chunk)).filter(chunk => chunk.includes('node_modules not linked'));
        expect(linkLines).toEqual(['[omc] node_modules not linked: the config cannot be read (invalid team.ops config).\n']);
      } finally {
        stderr.mockRestore();
      }
    });

    it('tells the scaled worker to install dependencies when its packages were not linked because of a workspace', async () => {
      gitWorktreeMocks.ensureWorkerWorktree.mockReturnValueOnce({ path: join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2'),
        branch: 'worker-2', detached: false, created: true, packagesNotLinked: 'workspaces' });
      loaderMocks.pluginConfig = { team: { ops: { linkNodeModules: true } } } as PluginConfig;

      const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const overlay = await readFile(join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-2', 'AGENTS.md'), 'utf-8');
      expect(overlay).toContain('Install dependencies in this worktree before you trust test results.');
    });

    it('adds no install note to the scaled worker when the leader has no node_modules to link', async () => {
      gitWorktreeMocks.ensureWorkerWorktree.mockReturnValueOnce({ path: join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2'),
        branch: 'worker-2', detached: false, created: true, packagesNotLinked: 'no_node_modules' });
      loaderMocks.pluginConfig = { team: { ops: { linkNodeModules: true } } } as PluginConfig;

      const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const overlay = await readFile(join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-2', 'AGENTS.md'), 'utf-8');
      expect(overlay).not.toContain('Install dependencies in this worktree before you trust test results.');
    });

    it('asks the worktree to link the leader packages when the switch is true on the host backend', async () => {
      loaderMocks.pluginConfig = { team: { ops: { linkNodeModules: true } } } as PluginConfig;

      await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(gitWorktreeMocks.ensureWorkerWorktree).toHaveBeenCalledWith(
        'demo-team', 'worker-2', expect.any(String), { mode: 'named', requireCleanLeader: true, linkNodeModules: true },
      );
    });

    it('asks for no link on the podman backend, where the leader checkout is not visible, even when the switch is true', async () => {
      loaderMocks.pluginConfig = { team: { ops: { linkNodeModules: true } } } as PluginConfig;

      await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1', OMC_TEAM_EXECUTION_BACKEND: 'podman' } as NodeJS.ProcessEnv);

      expect(gitWorktreeMocks.ensureWorkerWorktree).toHaveBeenCalledTimes(1);
      const options = gitWorktreeMocks.ensureWorkerWorktree.mock.calls[0]?.[3];
      expect(options).toEqual({ mode: 'named', requireCleanLeader: true });
      expect(options).not.toHaveProperty('linkNodeModules');
    });
  });

  it('rolls back spawned effects when shutdown wins the config revision', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2',
      detached: false, created: true });
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    teamOpsMocks.teamWriteWorkerIdentity.mockImplementation(async (teamName: string, workerName: string) => {
      const workerDir = absPath(cwd, TeamPaths.workerDir(teamName, workerName));
      await mkdir(workerDir, { recursive: true });
      await writeFile(join(workerDir, 'identity.json'), '{}');
    });
    monitorMocks.saveTeamConfigAtRevision
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockImplementation(async () => {
        config = { ...config, workers: config.workers.filter(worker => worker.name !== 'worker-2'), worker_count: 1,
          lifecycle_state: 'shutting_down', state_revision: 8 };
        throw new Error('stale_state_revision');
      });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('config commit lost its revision');
    expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalledWith(['kill-pane', '-t', '%12'], { stdio: 'pipe' });
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(existsSync(absPath(cwd, TeamPaths.workerDir('demo-team', 'worker-2')))).toBe(false);
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1']);
    expect(config.lifecycle_state).toBe('shutting_down');
    // Release is blocked while lifecycle is shutting_down (post-commit race guard).
    expect(monitorMocks.saveTeamConfigAtRevision).toHaveBeenCalledTimes(4);
    expect(monitorMocks.saveTeamConfig).not.toHaveBeenCalled();
  });

  it('rolls back every spawned effect when worker identity publication fails', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2',
      detached: false, created: true });
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValue(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('post-effect failed');
    expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalledWith(['kill-pane', '-t', '%12'], { stdio: 'pipe' });
    expect(workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'attempt-%12' }),
      'scale_up_rollback',
      expect.any(Function),
      expect.any(Function),
    );
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1']);
  });

  // OMC_TEAM_KILL_PANE_TREE: the rollback of a scale up reads the pane tree right before the provider is terminated (the real retirement runs its
  // last argument there) and signals it first in its cleanup, also when the pane is dead by then: once the provider is gone a descendant that
  // left its process group is no longer below the pane's root, and the kill of the pane would read the tree only after that.
  it.each([['the pane is still alive when the provider is gone', false], ['the pane is already dead when the provider is gone', true]])('a rolled back scale up signals the pane tree read before the provider was terminated first when %s', async (_what, paneDeadWithProvider) => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    const events: string[] = [];
    let providerGone = false;
    let paneKilled = false;
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2',
      detached: false, created: true });
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValue(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => ((paneDeadWithProvider ? providerGone : paneKilled) ? 'dead' : 'alive'));
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => { events.push('kill-pane'); paneKilled = true; return { outcome: 'exited', survivors: [] }; });
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      events.push('capture');
      return providerGone ? null : tree;
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => { events.push('terminate'); return { outcome: 'unverifiable', survivors: [4001] }; });
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (_attempt, _reason, cleanup, beforeProviderTermination) => {
      await beforeProviderTermination?.();
      providerGone = true;
      events.push('provider-ended');
      return cleanup();
    });
    try {
      const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: false });
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledWith(tmuxSessionMocks.tmuxServerIdentity, '%12');
      expect(tmuxSessionMocks.terminatePaneProcessTree).toHaveBeenCalledWith(tree);
      // The survivor of the tree is named for the new worker, whichever of the rollback's cleanups reads it.
      expect(tmuxSessionMocks.warnPaneTreeSurvivors).toHaveBeenCalledWith('worker-2', expect.arrayContaining([{ outcome: 'unverifiable', survivors: [4001] }]));
      expect(events).toEqual(paneDeadWithProvider ? ['capture', 'provider-ended', 'terminate'] : ['capture', 'provider-ended', 'terminate', 'kill-pane']);
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      // The kill once-implementation is left unused when the pane is dead with its provider; mockReset also restores the default of the mock.
      tmuxSessionMocks.killOwnedWorkerPane.mockReset();
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // The tree is read only of a pane the kill of the pane would not refuse: not the pane of the leader, not a reserved one, and one that still
  // shows to be a pane of the team's provider target when it is read. The mocked adoption reports the new pane (%12) as such a pane (and the
  // mocked proof of membership holds), and the mocked tree would be signalled if it were read.
  it.each([
    ['the pane of the leader', { leaderPaneId: '%12' }, 'owned'],
    ['a reserved pane', { reservedPaneIds: ['%12'] }, 'owned'],
    ['a pane that left the target of the team', {}, 'foreign'],
  ])('a rolled back scale up reads and signals no pane tree of %s', async (_what, excluded, membership) => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2',
      detached: false, created: true });
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    teamOpsMocks.teamWriteWorkerIdentity.mockRejectedValue(new Error('identity write failed'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    const adoptDefault = tmuxSessionMocks.adoptWorkerPaneOwnership.getMockImplementation()!;
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementation(async (input) => {
      const adopted = await adoptDefault(input);
      return input.paneId === '%12'
        ? { ...adopted, ownership: { ...adopted.ownership, ...excluded } as typeof adopted.ownership }
        : adopted;
    });
    tmuxSessionMocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: membership });
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockResolvedValue(tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    let hookRan = false;
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (_attempt, _reason, cleanup, beforeProviderTermination) => {
      await beforeProviderTermination?.();
      hookRan = true;
      return cleanup();
    });
    try {
      const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: false });
      expect(hookRan).toBe(true);
      expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.verifyTeamTargetOwnership.mockResolvedValue({ kind: 'owned' });
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it('cleans the exact partial worktree and worker directory when worktree creation throws', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    gitWorktreeMocks.ensureWorkerWorktree.mockImplementation(() => {
      rmSync(worktreePath, { recursive: true, force: true });
      mkdirSync(worktreePath, { recursive: true });
      throw new Error('metadata publication failed');
    });
    gitWorktreeMocks.removeWorkerWorktree.mockImplementation(() => rmSync(worktreePath, { recursive: true, force: true }));

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(absPath(cwd, TeamPaths.workerDir('demo-team', 'worker-2')))).toBe(false);
  });

  it('keeps a pre-existing unregistered worktree directory when its creation is refused', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(getOmcRoot(resolve(cwd)), 'team', 'demo-team', 'worktrees', 'worker-2');
    const userFile = join(worktreePath, 'user-notes.txt');
    await mkdir(worktreePath, { recursive: true });
    await writeFile(userFile, 'keep me');
    gitWorktreeMocks.ensureWorkerWorktree.mockImplementation(() => {
      throw new Error('worktree_path_mismatch: existing path is not a registered git worktree');
    });
    gitWorktreeMocks.removeWorkerWorktree.mockImplementation(() => rmSync(worktreePath, { recursive: true, force: true }));

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(existsSync(userFile)).toBe(true);
  });

  it('does not report a reused worktree as a rollback failure when a later step of the scale-up fails', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(getOmcRoot(resolve(cwd)), 'team', 'demo-team', 'worktrees', 'worker-2');
    await mkdir(worktreePath, { recursive: true });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2', detached: false, created: false });
    gitWorktreeMocks.restoreWorktreeRootAgents.mockReturnValue({ restored: false, reason: 'no_backup' });
    modelContractMocks.buildWorkerArgv.mockImplementation(() => { throw new Error('argv refused'); });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('rollback incomplete');
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('does not fail the rollback on a reused worktree of a worker already reserved in config', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(getOmcRoot(resolve(cwd)), 'team', 'demo-team', 'worktrees', 'worker-2');
    await mkdir(worktreePath, { recursive: true });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2', detached: false, created: false });
    gitWorktreeMocks.restoreWorktreeRootAgents.mockReturnValue({ restored: false, reason: 'no_backup' });
    tmuxSessionMocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async (
      splitTarget: string,
      direction: 'right' | 'down',
      _cwd: string,
    ) => ({
      commandSucceeded: false as const, provider: 'tmux' as const, splitTarget, direction, rawOutput: '', stderr: 'split refused', paneId: null,
    }));

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain('rollback incomplete');
    expect(config.active_scale_up?.phase).not.toBe('failed');
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('records durable orphan evidence when split succeeds without an addressable pane id', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'disabled' });
    tmuxUtilsMocks.tmuxSpawn.mockImplementation((args: string[]) => {
      if (args[0] === 'display-message') return { status: 0, stdout: 'demo-session:0\n', stderr: '' };
      if (args[0] === 'split-window') return { status: 0, stdout: '', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('rollback incomplete');
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'),
      expect.stringContaining('unaddressable_spawned_pane:<missing>'));
    expect(existsSync(absPath(cwd, TeamPaths.workerDir('demo-team', 'worker-2')))).toBe(false);
  });

  it('publishes durable orphan evidence when pane and worktree cleanup cannot be verified', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2, worktree_mode: 'named' });
    const worktreePath = join(cwd, '.omc', 'team', 'demo-team', 'worktrees', 'worker-2');
    await mkdir(worktreePath, { recursive: true });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({ path: worktreePath, branch: 'worker-2',
      detached: false, created: true });
    gitWorktreeMocks.installWorktreeRootAgents.mockReturnValue(undefined);
    gitWorktreeMocks.removeWorkerWorktree.mockImplementation(() => { throw new Error('worktree busy'); });
    tmuxUtilsMocks.tmuxExec.mockImplementation(() => { throw new Error('pane still alive'); });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('alive');
    monitorMocks.saveTeamConfigAtRevision
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockImplementationOnce(async (nextConfig: TeamConfig) => { config = nextConfig; return true; })
      .mockRejectedValue(new Error('stale_state_revision'));

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain('rollback incomplete');
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'),
      expect.stringContaining('cleanup_failures'));
    expect(existsSync(worktreePath)).toBe(true);
  });

  it('revalidates the lifecycle reservation before scale-down effects when recovery appears during drain', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    let recoveryInjected = false;
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      if (!recoveryInjected) {
        recoveryInjected = true;
        const revision = (config.state_revision ?? 0) + 1;
        const now = new Date().toISOString();
        config = { ...config, state_revision: revision, active_recovery: {
          request_id: 'request-race', recovery_id: 'recovery-race', worker_name: 'worker-2',
          owner_epoch: 2, owner_nonce: 'owner', phase: 'active', state_revision: revision,
          created_at: now, updated_at: now,
        } };
      }
      return { state: 'idle', updated_at: new Date().toISOString() };
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 25 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(config.active_recovery?.recovery_id).toBe('recovery-race');
    expect(config.active_scale_down).toMatchObject({ phase: 'failed', failure_reason: 'scale_down_fence_lost_before_effects' });
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'),
      expect.stringContaining('scale_down_fence_lost_before_effects'));
  });

  it('refuses a scale-down of a sleeping team before any drain request, pane change, or fence write', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 2, sleep: SLEEP_STATE,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 25 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Reason: before the change the sleep field was not read, so the drain fence was written and the drain requested.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(teamOpsMocks.teamReadWorkerStatus).not.toHaveBeenCalled();
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(config.active_scale_down).toBeUndefined();
  });

  it('refuses a scale-down when the sleep begins between the unlocked read and the locked re-read', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    // The first (unlocked) read sees an awake team; the sleep is recorded before the locked re-read.
    let reads = 0;
    teamOpsMocks.teamReadConfig.mockImplementation(async () => {
      reads += 1;
      const snapshot = config;
      if (reads === 1) config = { ...config, state_revision: 5, sleep: SLEEP_STATE };
      return snapshot;
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 25 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Reason: the locked re-check before the change did not read the sleep field, so the drain fence was written here.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(teamOpsMocks.teamReadWorkerStatus).not.toHaveBeenCalled();
    expect(config.active_scale_down).toBeUndefined();
  });

  it('releases the drain fence without marking it failed when the sleep begins during the drain', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    let slept = false;
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      if (!slept) {
        slept = true;
        config = { ...config, state_revision: (config.state_revision ?? 0) + 1, sleep: SLEEP_STATE };
      }
      return { state: 'idle', updated_at: new Date().toISOString() };
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 25 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // The effects step must see the sleep and stop before it removes worker-2 or kills its pane; worker-2 carries a full launch so that removal would run.
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(config.active_scale_down).toBeUndefined();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(teamOpsMocks.writeAtomic).not.toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'), expect.anything());
  });

  it('installs the drain fence for a team without a sleep field as before', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).not.toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(monitorMocks.saveTeamConfigAtRevision.mock.calls.some(([next]) => next?.active_scale_down?.phase === 'draining')).toBe(true);
    expect('sleep' in config).toBe(false);
  });

  it('removes the pane trees saved before the drain request when the scale down stops before it terminates any provider', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => 'alive');
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    const loaded = { attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started' };
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue(loaded);
    workerLaunchMocks.discardWorkerLaunchFencedCapture.mockClear();
    let recoveryInjected = false;
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      if (!recoveryInjected) {
        recoveryInjected = true;
        const revision = (config.state_revision ?? 0) + 1;
        const now = new Date().toISOString();
        config = { ...config, state_revision: revision, active_recovery: {
          request_id: 'request-race', recovery_id: 'recovery-race', worker_name: 'worker-2',
          owner_epoch: 2, owner_nonce: 'owner', phase: 'active', state_revision: revision,
          created_at: now, updated_at: now,
        } };
      }
      return { state: 'idle', updated_at: new Date().toISOString() };
    });
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 25 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
      expect(workerLaunchMocks.discardWorkerLaunchFencedCapture).toHaveBeenCalledWith(loaded);
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it.each<'dead' | 'unknown'>(['dead', 'unknown'])('keeps the pane trees saved for a worker whose pane is %s when the scale down stops before it terminates any provider', async (leftState) => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    config = makeConfig({
      state_revision: 4,
      worker_count: 3,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
        { name: 'worker-3', index: 3, role: 'claude', assigned_tasks: [], pane_id: '%3', worker_cli: 'claude',
          launch_attempt_id: 'attempt-3', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    // both panes are alive while the trees are read; worker-2 finishes and its pane is gone (or cannot be read) by the time the scale down stops
    let finished = false;
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (finished && paneId === '%2' ? leftState : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    const loadedFor = (attemptId: string) => ({ attempt_id: attemptId, currentPath: '/tmp/current', decisionPath: `/tmp/decision-${attemptId}`, startedPath: '/tmp/started' });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockImplementation((async (input: { attemptId: string }) => loadedFor(input.attemptId)) as unknown as () => ReturnType<typeof workerLaunchMocks.loadWorkerLaunchAttempt>);
    workerLaunchMocks.discardWorkerLaunchFencedCapture.mockClear();
    let recoveryInjected = false;
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      if (!recoveryInjected) {
        recoveryInjected = true;
        finished = true;
        const revision = (config.state_revision ?? 0) + 1;
        const now = new Date().toISOString();
        config = { ...config, state_revision: revision, active_recovery: {
          request_id: 'request-race', recovery_id: 'recovery-race', worker_name: 'worker-3',
          owner_epoch: 2, owner_nonce: 'owner', phase: 'active', state_revision: revision,
          created_at: now, updated_at: now,
        } };
      }
      return { state: 'idle', updated_at: new Date().toISOString() };
    });
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2', 'worker-3'], drainTimeoutMs: 25 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
      // the tree of the worker that is known to be alive goes; the one of the worker whose pane is gone or cannot be read stays for a retry
      expect(workerLaunchMocks.discardWorkerLaunchFencedCapture.mock.calls.map((call) => (call[0] as { attempt_id: string }).attempt_id)).toEqual(['attempt-3']);
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it('refuses scale-down without positive pane identity before destructive effects', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [] },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'scale_down_worker_liveness_unknown:missing_pane_id:worker-2' });
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'),
      expect.stringContaining('missing_pane_id:worker-2'));
  });

  it('preserves workers and claims when a scale-down launch receipt is missing', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2',
          worker_cli: 'claude',
          launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/claude', args: [] } },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'provider_cleanup_unverified:worker-2' });
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({
      phase: 'failed',
      instance_id: TEAM_INSTANCE_ID,
      workers: [expect.objectContaining({
        name: 'worker-2',
        provider: 'claude',
        launch_descriptor: expect.objectContaining({ provider: 'claude' }),
      })],
    });
  });

  it('preserves workers and worktrees when a launch receipt is unreadable', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2',
          worker_cli: 'claude', launch_attempt_id: 'missing-receipt',
          launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/claude', args: [] } },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('unknown');
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockImplementation(async () => null as unknown as {
      attempt_id: string;
      currentPath: string;
      decisionPath: string;
      startedPath: string;
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'provider_cleanup_unverified:worker-2' });
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('rejects a stale replacement instance before scale-down effects', async () => {
    const original = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    const replacement = makeConfig({
      state_revision: 4,
      instance_id: '33333333-3333-4333-8333-333333333333',
      worker_count: 2,
      workers: original.workers,
    });
    config = original;
    monitorMocks.migrateTeamConfigRevision
      .mockImplementationOnce(async () => {
        config = replacement;
        return { config: replacement, stateRevision: replacement.state_revision ?? 0 };
      })
      .mockImplementation(async () => {
        config = replacement;
        return { config: replacement, stateRevision: replacement.state_revision ?? 0 };
      });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_instance_mismatch' });
    expect(tmuxUtilsMocks.tmuxSpawn).not.toHaveBeenCalledWith(expect.arrayContaining(['split-window']));
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });

  it('publishes scale-down evidence even when durable failure marking throws after pane effects', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: { schema_version: 1, provider: 'claude', model: null,
            binary: '/usr/bin/claude', args: [] } },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('unknown');
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded',
      currentPath: '/tmp/current',
      decisionPath: '/tmp/decision',
      startedPath: '/tmp/started',
    });
    tmuxSessionMocks.killOwnedWorkerPane.mockRejectedValueOnce(new Error('kill failed after partial effect'));
    monitorMocks.readRevisionedTeamConfig.mockReset();
    monitorMocks.readRevisionedTeamConfig
      .mockImplementationOnce(async () => ({ config, stateRevision: config.state_revision ?? 0 }))
      .mockRejectedValueOnce(new Error('config read unavailable'))
      .mockImplementation(async () => ({ config, stateRevision: config.state_revision ?? 0 }));

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'pane_cleanup_failed:worker-2:kill failed after partial effect' });
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(expect.stringContaining('scaling-rollback'),
      expect.stringMatching(/pane_cleanup_failed:worker-2:kill failed after partial effect[\s\S]*config_mark_error[\s\S]*config read unavailable/));
  });

  it('never reclaims an incomplete active scale-down owner record', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    Object.assign(config, { active_scale_down: {
      operation_id: 'incomplete-owner', phase: 'draining', instance_id: TEAM_INSTANCE_ID,
      pid: 0, process_started_at: '',
      workers: [{ name: 'worker-2', pane_id: '%2' }], state_revision: 4,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    } });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(config.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('never reclaims a cross-platform active scale-down owner record', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'cross-platform-owner', phase: 'draining', instance_id: TEAM_INSTANCE_ID, pid: 2_147_483_647,
        process_started_at: process.platform === 'linux' ? 'win32:123' : 'linux:123',
        workers: [{ name: 'worker-2', pane_id: '%2' }], state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
  });

  it('reclaims a failed scale-down fence when the owner process is dead', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'failed-dead-owner', phase: 'failed', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, failure_reason: 'pane_cleanup_failed',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Must not stay wedged; must RESUME exact operation/targets (not retarget to worker-1).
    expect(result).not.toEqual({ ok: false, error: 'team_mutation_busy' });
    // Durable transaction identity preserved through reclaim write
    const saved = monitorMocks.saveTeamConfigAtRevision.mock.calls.map((c: any[]) => c[0]);
    const resumed = saved.find((c: any) => c?.active_scale_down?.operation_id === 'failed-dead-owner');
    expect(resumed).toBeTruthy();
    expect(resumed.active_scale_down.workers).toEqual([{ name: 'worker-2', pane_id: '%2' }]);
  });

  it('reclaims a failed scale-down fence for the same live owner (resumable cleanup)', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'failed-same-owner', phase: 'failed', instance_id: TEAM_INSTANCE_ID, pid: process.pid,
        process_started_at: 'linux:same', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, failure_reason: 'pane_cleanup_failed',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(false);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:same');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).not.toEqual({ ok: false, error: 'team_mutation_busy' });
  });

  it('does not reclaim an effects-phase scale-down fence even when the owner is dead', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'effects-dead-owner', phase: 'effects', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
  });

  function stubLiveDrainedWorker(): void {
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
  }

  it('scale-down runs without OMC_TEAM_SCALING_ENABLED', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 });

    expect(result).toEqual({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
  });

  it('a release may take the last worker, and without release that stays refused', async () => {
    config = makeConfig({ state_revision: 4 });
    stubLiveDrainedWorker();

    const refused = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 1_000 });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('Cannot remove all workers') });

    const released = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 1_000, release: true });
    expect(released).toMatchObject({ ok: true, removedWorkers: ['worker-1'], newWorkerCount: 0 });
    expect(config.workers).toEqual([]);
  });

  it('a release names exactly one worker', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1', 'worker-2'], release: true });

    expect(result).toEqual({ ok: false, error: 'release_requires_one_worker' });
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('a release refuses to retarget the unfinished failed attempt of another worker, before it changes anything', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'failed-worker-2', phase: 'failed', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, failure_reason: 'pane_cleanup_failed',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'release_unfinished:worker-2' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.active_scale_down).toMatchObject({ operation_id: 'failed-worker-2', phase: 'failed' });
  });

  it('a release does not replace the drain of a dead owner that names another worker', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'draining-worker-2', phase: 'draining', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'release_unfinished:worker-2' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.active_scale_down).toMatchObject({ operation_id: 'draining-worker-2', phase: 'draining' });
  });

  it('a release resumes the effects of a dead owner and reports the returned tasks and the record', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
      active_scale_down: {
        operation_id: 'effects-dead-owner', phase: 'effects', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process',
        workers: [{ name: 'worker-2', pane_id: '%2', launch_attempt_id: 'attempt-2', provider: 'claude', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR }],
        state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');
    stubLiveDrainedWorker();
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockResolvedValueOnce(['3', '5']);

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toMatchObject({
      ok: true,
      removedWorkers: ['worker-2'],
      newWorkerCount: 1,
      returnedTaskIds: ['3', '5'],
      keptWorktrees: [],
      releaseRecordPath: expect.stringContaining('releases/worker-2-effects-dead-owner.json'),
    });
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(teamOpsMocks.writeAtomic).toHaveBeenCalledWith(
      expect.stringContaining('releases/worker-2-effects-dead-owner.json'),
      expect.stringContaining('"returned_task_ids": ['),
    );
  });

  it('a release whose task return fails stops before the config drops the worker, failed and resumable', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockRejectedValueOnce(Object.assign(new Error('task 3 claim is held'), { taskId: '3' }));

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'task_release_failed:3' });
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ phase: 'failed', failure_reason: 'task_release_failed:3' });
  });

  it('a release whose return of a later task fails reports the tasks it already returned', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();
    // Task 3 went back to the queue; task 5 is locked by another owner, so its return fails.
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockRejectedValueOnce(
      Object.assign(new Error('task_release_lock_failed:5'), { taskId: '5', returnedTaskIds: ['3'] }),
    );

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'task_release_failed:5', returnedTaskIds: ['3'] });
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ phase: 'failed', failure_reason: 'task_release_failed:5' });
  });

  it('a plain scale-down refuses to resume a failed release: only a release finishes it', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'failed-release', phase: 'failed', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, failure_reason: 'task_release_failed:3', release: true,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      } as TeamScaleDownAttempt,
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');
    stubLiveDrainedWorker();

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 });

    expect(result).toEqual({ ok: false, error: 'release_unfinished:worker-2' });
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).not.toHaveBeenCalled();
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
    expect(config.active_scale_down).toMatchObject({ operation_id: 'failed-release', phase: 'failed' });
  });

  it('a plain scale-down does not replace the drain of a dead owner that names another worker', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_down: {
        operation_id: 'draining-worker-2', phase: 'draining', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2', pane_id: '%2' }],
        state_revision: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 1_000 });

    expect(result).toEqual({ ok: false, error: 'release_unfinished:worker-2' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.active_scale_down).toMatchObject({ operation_id: 'draining-worker-2', phase: 'draining' });
  });

  it('a resumed release reports the tasks its interrupted run returned, and returns none of them again', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockRejectedValueOnce(
      Object.assign(new Error('task_release_lock_failed:5'), { taskId: '5', returnedTaskIds: ['3'] }),
    );

    const interrupted = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(interrupted).toEqual({ ok: false, error: 'task_release_failed:5', returnedTaskIds: ['3'] });
    expect(config.active_scale_down).toMatchObject({ phase: 'failed', returned_task_ids: ['3'] });

    // Task 3 is no longer owned by the worker, so the resumed return hands back task 5 only.
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockResolvedValueOnce(['5']);
    const resumed = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(resumed).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1, returnedTaskIds: ['3', '5'] });
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).toHaveBeenCalledTimes(2);
    const record = teamOpsMocks.writeAtomic.mock.calls.find(([path]) => String(path).includes('releases/worker-2-'));
    expect(JSON.parse(String(record?.[1]))).toMatchObject({ returned_task_ids: ['3', '5'] });
  });

  it('a resumed release keeps the tasks returned before its record could not be written', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockResolvedValueOnce(['3', '5']);
    teamOpsMocks.writeAtomic.mockImplementation(async (path: string) => {
      if (String(path).includes('releases/')) throw new Error('record write failed');
    });
    let interrupted: unknown;
    try {
      interrupted = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });
    } finally {
      teamOpsMocks.writeAtomic.mockReset();
    }

    expect(interrupted).toEqual({ ok: false, error: 'release_record_failed:worker-2', returnedTaskIds: ['3', '5'] });
    expect(config.active_scale_down).toMatchObject({ phase: 'failed', returned_task_ids: ['3', '5'] });

    // Every task is already back in the queue, so the resumed return finds none.
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockResolvedValueOnce([]);
    const resumed = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(resumed).toMatchObject({ ok: true, removedWorkers: ['worker-2'], returnedTaskIds: ['3', '5'] });
    const record = teamOpsMocks.writeAtomic.mock.calls.find(([path]) => String(path).includes('releases/worker-2-'));
    expect(JSON.parse(String(record?.[1]))).toMatchObject({ returned_task_ids: ['3', '5'] });
  });

  it('a release whose authority is lost after the retirement refuses with release_interrupted_after_stop, before it returns tasks or drops the worker', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    stubLiveDrainedWorker();
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (_attempt, _reason, cleanup) => {
      // Another owner takes the scale-down reservation while the provider of the worker is retired.
      config = { ...config, active_scale_down: { ...config.active_scale_down!, operation_id: 'taken-over' } };
      return cleanup();
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: false, error: 'release_interrupted_after_stop' });
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).not.toHaveBeenCalled();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('a release takes a parked worker without a pane as stopped: no drain and no pane close, while its tasks and record still go', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [],
          parked: { pane_id: '%2', reason: 'sleep', interrupted: false, parked_at: '2026-12-31T07:00:00.000Z', conversation: null } },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(teamOpsMocks.writeAtomic.mock.calls.some(([, body]) => String(body).includes('"draining"'))).toBe(false);
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).toHaveBeenCalledWith('demo-team', 'worker-2', resolve(cwd));
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(config.active_scale_down).toBeUndefined();
  });

  it('a release takes a worker that was never launched as stopped: no pane is closed and the worker leaves the config', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [] },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(config.active_scale_down).toBeUndefined();
  });

  it('refuses a release of a worker without a pane whose death cannot be proved, and leaves the team unchanged', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'scale_down_worker_liveness_unknown:missing_pane_id:worker-2' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(teamOpsMocks.teamReturnTasksOfReleasedWorker).not.toHaveBeenCalled();
    expect(config.active_scale_down).toBeUndefined();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('refuses a release of a parked worker whose cleanup is still pending, and leaves the team unchanged', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [],
          parked: { pane_id: '%2', reason: 'restart', interrupted: true, parked_at: '2026-12-31T07:00:00.000Z', conversation: null, cleanup_pending: true } },
      ],
    });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'scale_down_worker_liveness_unknown:missing_pane_id:worker-2' });
    expect(monitorMocks.saveTeamConfigAtRevision).not.toHaveBeenCalled();
    expect(config.active_scale_down).toBeUndefined();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('a release of a cmux worker takes its provider death from the launch record once the surface is closed', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    // A cmux surface reads as unknown once it is closed, never as dead.
    let closed = false;
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (closed && paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      closed = true;
      return { outcome: 'exited', survivors: [] };
    });
    workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('dead');
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
      expect(workerLaunchMocks.observeWorkerLaunchProvider).toHaveBeenCalled();
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
      expect(config.active_scale_down).toBeUndefined();
    } finally {
      workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    }
  });

  it('a release of a cmux worker whose provider death is not proved fails as before and keeps the worker', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    let closed = false;
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (closed && paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      closed = true;
      return { outcome: 'exited', survivors: [] };
    });
    workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

      expect(result).toEqual({ ok: false, error: 'pane_cleanup_failed:worker-2:pane_liveness_unknown' });
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
      expect(config.active_scale_down).toMatchObject({
        phase: 'failed',
        failure_reason: 'pane_cleanup_failed:worker-2:pane_liveness_unknown',
      });
    } finally {
      workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    }
  });

  it('a retried release of a cmux worker whose surface an earlier attempt closed takes the provider death from its launch record', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    let closed = false;
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (closed && paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => {
      closed = true;
      return { outcome: 'exited', survivors: [] };
    });
    // The surface is closed, and then the return of the tasks fails: the release stops after the retirement.
    teamOpsMocks.teamReturnTasksOfReleasedWorker.mockRejectedValueOnce(Object.assign(new Error('task 3 claim is held'), { taskId: '3' }));
    workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('dead');
    try {
      const first = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });
      expect(first).toEqual({ ok: false, error: 'task_release_failed:3' });
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
      expect(config.active_scale_down).toMatchObject({ phase: 'failed', failure_reason: 'task_release_failed:3' });

      // The retry finds the surface no longer listed: it is refused as foreign, and nothing is closed a second time.
      tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementationOnce(async () => ({ ok: false, reason: 'pane_foreign' }));
      // The closed surface is no longer in the workspace: the membership read used by the cleanup is false, once.
      tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockImplementationOnce(async () => false);
      const retry = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

      expect(retry).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
      expect(config.active_scale_down).toBeUndefined();
    } finally {
      workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    }
  });

  it('a release of a cmux worker whose surface was gone before the first attempt is judged by its launch record and closes nothing', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementationOnce(async () => ({ ok: false, reason: 'pane_foreign' }));
    // The surface is not in the workspace: the membership read used by the cleanup is false, once.
    tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockImplementationOnce(async () => false);
    workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('dead');
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
      expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalledWith(['kill-pane', '-t', 'surface-2'], { stdio: 'pipe' });
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
      expect(config.active_scale_down).toBeUndefined();
    } finally {
      workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    }
  });

  it('a release of a cmux worker refused as foreign without proof of its death fails, and closes nothing', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementationOnce(async () => ({ ok: false, reason: 'pane_foreign' }));
    // The surface is not in the workspace: the membership read used by the cleanup is false, once.
    tmuxSessionMocks.workerPaneBelongsToOwnedProviderTarget.mockImplementationOnce(async () => false);
    workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

      expect(result).toEqual({ ok: false, error: 'pane_cleanup_failed:worker-2:pane_liveness_unknown' });
      expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
      expect(tmuxUtilsMocks.tmuxExec).not.toHaveBeenCalledWith(['kill-pane', '-t', 'surface-2'], { stdio: 'pipe' });
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
      expect(config.active_scale_down).toMatchObject({
        phase: 'failed',
        failure_reason: 'pane_cleanup_failed:worker-2:pane_liveness_unknown',
      });
    } finally {
      workerLaunchMocks.observeWorkerLaunchProvider.mockResolvedValue('unknown');
    }
  });

  it('a release of a cmux worker whose pane membership cannot be read is still refused before the retirement', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'surface-2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async (paneId?: string) => (paneId === 'surface-2' ? 'unknown' : 'alive'));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    tmuxSessionMocks.adoptWorkerPaneOwnership.mockImplementationOnce(async () => ({ ok: false, reason: 'pane_membership_unavailable' }));

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toEqual({ ok: false, error: 'pane_cleanup_failed:worker-2:pane_membership_unavailable' });
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(workerLaunchMocks.observeWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('a release resumes a failed fence that stopped on a missing pane, once the worker is provably stopped', async () => {
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [],
          parked: { pane_id: '%2', reason: 'sleep', interrupted: false, parked_at: '2026-12-31T07:00:00.000Z', conversation: null } },
      ],
      active_scale_down: {
        operation_id: 'failed-missing-pane', phase: 'failed', instance_id: TEAM_INSTANCE_ID, pid: 999_999,
        process_started_at: 'dead-process', workers: [{ name: 'worker-2' }],
        state_revision: 4, failure_reason: 'scale_down_worker_liveness_unknown:missing_pane_id:worker-2',
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    processIdentityMocks.isProcessIdentityDead.mockReturnValue(true);
    processIdentityMocks.currentProcessStartIdentity.mockReturnValue('linux:live');

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000, release: true });

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-2'], newWorkerCount: 1 });
    expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1']);
    expect(config.active_scale_down).toBeUndefined();
  });

  it('scale-up still refuses to run without OMC_TEAM_SCALING_ENABLED', async () => {
    await expect(scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd, {} as NodeJS.ProcessEnv))
      .rejects.toThrow('Dynamic scaling is disabled');
  });

  it('reclaims a committed scale-up fence after release write failure without duplicating workers', async () => {
    config = makeConfig({ state_revision: 5, next_worker_index: 3, worktree_mode: 'disabled',
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_up: {
        operation_id: 'committed-but-unreleased', phase: 'committed', pid: 999_999, instance_id: TEAM_INSTANCE_ID,
        process_started_at: 'dead-process', state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'reclaim committed fence' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_SKIP_READY_WAIT: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, newWorkerCount: 3, nextWorkerIndex: 4 });
    expect(config.active_scale_up).toBeUndefined();
    // Workers are not duplicated
    expect(config.workers.map(w => w.name)).toEqual(['worker-1', 'worker-2', 'worker-3']);
  });

  it('does not reclaim an effects-phase fence even when the owner process is dead', async () => {
    config = makeConfig({ state_revision: 5, next_worker_index: 3, worktree_mode: 'disabled',
      active_scale_up: {
        operation_id: 'effects-dead-owner', phase: 'effects', pid: 999_999, instance_id: TEAM_INSTANCE_ID,
        process_started_at: 'dead-process', state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });

    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'blocked by effects fence' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false });
    expect(config.active_scale_up?.phase).toBe('effects');
  });

  it('reconciles a committed fence: scale-down passes fence gate and enters owned-worker drain', async () => {
    config = makeConfig({ state_revision: 5, next_worker_index: 3, worktree_mode: 'disabled',
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_up: {
        operation_id: 'committed-but-unreleased', phase: 'committed', pid: 999_999, instance_id: TEAM_INSTANCE_ID,
        process_started_at: 'dead-process', state_revision: 4,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    // Positive proof: the committed fence did NOT block scale-down from
    // entering the drain phase. The scale-down reservation was acquired
    // (active_scale_down was written), proving the fence was reconciled.
    expect(config.active_scale_down?.operation_id).toBeDefined();
    // The committed scale-up fence was cleared by the scale-down reservation
    expect(config.active_scale_up).toBeUndefined();
    // Worker set unchanged at this point (drain hasn't completed)
    expect(config.workers.map(w => w.name)).toEqual(['worker-1', 'worker-2']);
    // State revision advanced past the stale fence
    expect(config.state_revision).toBeGreaterThan(5);
  });

  // The leader asks the workers to drain and waits; a worker that finishes exits, and its pane root goes with it. The tree read before the
  // request (OMC_TEAM_KILL_PANE_TREE) is the only one that still has the descendants, and it is signalled although the pane is gone.
  it('signals the pane tree read before the drain request when the pane root exits during the drain wait', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    const events: string[] = [];
    let rootGone = false;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      events.push('capture');
      return rootGone ? null : tree;
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => { events.push('terminate'); return { outcome: 'unverifiable', survivors: [4001] }; });
    teamOpsMocks.writeAtomic.mockReset();
    teamOpsMocks.writeAtomic.mockImplementation(async (_path: string, text: string) => {
      if (String(text).includes('"draining"')) events.push('drain-request');
    });
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      rootGone = true; // the worker finished and exited during the wait
      return { state: 'done', updated_at: new Date().toISOString() };
    });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    try {
      await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      // the drain wait reads the pane again before it looks at the worker; the tree is the same, so it is held and signalled once
      expect(events.slice(0, 4)).toEqual(['capture', 'drain-request', 'capture', 'terminate']);
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledTimes(2);
      expect(tmuxSessionMocks.capturePaneProcessTree).toHaveBeenCalledWith(tmuxSessionMocks.tmuxServerIdentity, '%2');
      expect(tmuxSessionMocks.terminatePaneProcessTree).toHaveBeenCalledTimes(1);
      expect(tmuxSessionMocks.terminatePaneProcessTree).toHaveBeenCalledWith(tree);
      expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled(); // the pane is dead: the tree is all that was left to signal
      expect(tmuxSessionMocks.warnPaneTreeSurvivors).toHaveBeenCalledWith('worker-2', [{ outcome: 'unverifiable', survivors: [4001] }]);
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // The same drain, looked at from the persisted capture: the pane is gone by the fence, so the read there finds nothing, and the tree read before the
  // drain request is the only identity set there is. It is persisted with the retirement (what the hook of the fence gives back), so a leader interrupted
  // after the provider was ended and before the signal does not lose it: a retry cannot read it again from a dead pane.
  it('persists the pane tree read before the drain request when the pane root exits during the drain wait', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    let rootGone = false;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => (rootGone ? null : tree));
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      rootGone = true;
      return { state: 'done', updated_at: new Date().toISOString() };
    });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    let persisted: unknown;
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockClear();
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (_attempt, _reason, cleanup, beforeProviderTermination) => {
      persisted = await beforeProviderTermination?.();
      return cleanup();
    });
    try {
      await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(persisted).toEqual([{ panePid: 4000, pids: [4001], startIdentities: [[4001, 'linux:1:4001']] }]);
      // and the tree read before the drain request is on disk before that request goes out, not only at the fence
      expect(workerLaunchMocks.addToWorkerLaunchFencedCapture).toHaveBeenCalledWith(
        expect.objectContaining({ decisionPath: '/tmp/decision' }),
        [{ panePid: 4000, pids: [4001], startIdentities: [[4001, 'linux:1:4001']] }],
      );
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // A tree that cannot be written before the drain request is in memory only, and a worker that finishes during the drain exits with its
  // pane root: no drain request goes out, and the scale down fails as a retryable operation.
  it('requests no drain and fails the scale down when the pane tree read before the drain request cannot be saved', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => 'alive');
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockResolvedValueOnce(false);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).toMatchObject({ ok: false, error: 'pane_tree_capture_unsaved:worker-2' });
      expect(teamOpsMocks.writeAtomic.mock.calls.some((call) => String(call[1]).includes('"draining"'))).toBe(false); // no draining status, so no request to drain
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // A worker that is drained goes on running until it reports done or its pane dies. What it starts in that window, and then exits with, is in
  // neither the read before the drain request nor a read at the fence (the pane is gone by then): the drain wait reads the pane as well.
  it('reads the pane again during the drain wait and signals and persists a descendant the worker started before it exited', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    const startedLater = { panePid: 4000, pids: [4001, 4002], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001'], [4002, 'linux:1:4002']]) };
    let rootGone = false;
    let reads = 0;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      if (rootGone) return null;
      return ++reads === 1 ? tree : startedLater; // the first read is the one before the drain request
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      rootGone = true; // the worker finished, and exited, after the read of the drain wait
      return { state: 'done', updated_at: new Date().toISOString() };
    });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockClear();
    try {
      await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([tree, startedLater]);
      const first = { panePid: 4000, pids: [4001], startIdentities: [[4001, 'linux:1:4001']] };
      const second = { panePid: 4000, pids: [4001, 4002], startIdentities: [[4001, 'linux:1:4001'], [4002, 'linux:1:4002']] };
      expect(workerLaunchMocks.addToWorkerLaunchFencedCapture.mock.calls.map((call) => call[1])).toEqual([[first], [first, second]]);
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // A tree read during the drain wait that cannot be written is not a reason to stop once the drain requests are out: it is held, signalled in
  // phase 3 and written with the fence (which stops before it terminates a provider when that fails too).
  it('goes on and signals a descendant read during the drain wait when its write failed, and writes it again at the next read', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    const startedLater = { panePid: 4000, pids: [4001, 4002], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001'], [4002, 'linux:1:4002']]) };
    let rootGone = false;
    let reads = 0;
    let statusReads = 0;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      if (rootGone) return null;
      return ++reads === 1 ? tree : startedLater;
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      statusReads += 1;
      if (statusReads === 1) return { state: 'working', updated_at: new Date().toISOString() }; // one more poll: the write is tried again
      rootGone = true;
      return { state: 'done', updated_at: new Date().toISOString() };
    });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockReset();
    workerLaunchMocks.addToWorkerLaunchFencedCapture
      .mockResolvedValueOnce(true) // before the drain request
      .mockResolvedValueOnce(false) // the descendant read in the first poll
      .mockResolvedValue(true);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 10_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).not.toMatchObject({ ok: false, error: expect.stringContaining('pane_tree_capture_unsaved') });
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(startedLater);
      expect(workerLaunchMocks.addToWorkerLaunchFencedCapture.mock.calls.length).toBe(3); // the write that failed was tried again at the next read
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      workerLaunchMocks.addToWorkerLaunchFencedCapture.mockReset();
      workerLaunchMocks.addToWorkerLaunchFencedCapture.mockResolvedValue(true);
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  }, 30_000);

  // A live worker whose launch attempt cannot be loaded (missing, of an earlier version, another identity) cannot have its tree saved either.
  it('goes on with the tree in memory, and warns, when a tree read before the drain request cannot be saved and the switch does not require it', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    paneTreeSwitchMocks.captureRequired = false;
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    let rootGone = false;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (rootGone ? 'dead' : 'alive'));
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => (rootGone ? null : tree));
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    teamOpsMocks.teamReadWorkerStatus.mockImplementation(async () => {
      rootGone = true;
      return { state: 'done', updated_at: new Date().toISOString() };
    });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockReset();
    workerLaunchMocks.addToWorkerLaunchFencedCapture.mockResolvedValue(false); // no save of a tree succeeds
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 10_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).not.toMatchObject({ ok: false, error: expect.stringContaining('pane_tree_capture_unsaved') });
      expect(warn.mock.calls.map(([message]) => String(message))).toContain('[OMC] The process list of worker-2 could not be saved; closing continues.');
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toContainEqual(tree);
    } finally {
      warn.mockRestore();
      paneTreeSwitchMocks.captureRequired = null;
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      workerLaunchMocks.addToWorkerLaunchFencedCapture.mockReset();
      workerLaunchMocks.addToWorkerLaunchFencedCapture.mockResolvedValue(true);
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it('requests no drain and fails the scale down when the launch attempt of a worker with a read tree cannot be loaded', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => 'alive');
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.writeAtomic.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue(null as never);
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(result).toMatchObject({ ok: false, error: 'pane_tree_capture_unsaved:worker-2' });
      expect(teamOpsMocks.writeAtomic.mock.calls.some((call) => String(call[1]).includes('"draining"'))).toBe(false);
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // The pane stays alive through the drain wait. A descendant the worker starts after the read before the provider is ended (the second
  // read; the provider is ended under the launch lock, which the scale down may have to wait for) is in neither of the first two reads: the
  // read at the fence, right before the provider is ended, is the one that has it.
  it('signals a descendant started after the read before the provider is ended: it is read at the fence of the launch attempt', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    const startedLater = { panePid: 4000, pids: [4001, 4002], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001'], [4002, 'linux:1:4002']]) };
    const events: string[] = [];
    let killed = false;
    let fenced = false;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (killed ? 'dead' : 'alive'));
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => { events.push('kill-pane'); killed = true; return { outcome: 'exited', survivors: [] }; });
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockImplementation(async () => {
      events.push(fenced ? 'capture-at-fence' : 'capture');
      return fenced ? startedLater : tree;
    });
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    tmuxSessionMocks.terminatePaneProcessTree.mockImplementation(async () => { events.push('terminate'); return { outcome: 'exited', survivors: [] }; });
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockImplementationOnce(async (_attempt, _reason, cleanup, beforeProviderTermination) => {
      events.push('fence');
      fenced = true; // from here on the worker has started a second descendant
      await beforeProviderTermination?.();
      events.push('provider-ended');
      return cleanup();
    });
    try {
      await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(events).toEqual(['capture', 'capture', 'capture', 'fence', 'capture-at-fence', 'provider-ended', 'terminate', 'terminate', 'terminate', 'kill-pane']);
      expect(tmuxSessionMocks.terminatePaneProcessTree.mock.calls.map((call) => call[0])).toEqual([tree, tree, startedLater]);
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it('keeps a worker whose pane tree still has a running descendant after the pane is dead: the release fails and the worker stays', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const tree = { panePid: 4000, pids: [4001], startIdentities: new Map<number, string | null>([[4001, 'linux:1:4001']]) };
    let killed = false;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (killed ? 'dead' : 'alive'));
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => { killed = true; return { outcome: 'exited', survivors: [] }; });
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.capturePaneProcessTree.mockResolvedValue(tree);
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    // This test process is alive, so a descendant it names has not ended.
    tmuxSessionMocks.terminatePaneProcessTree.mockResolvedValue({ outcome: 'unverifiable', survivors: [process.pid] });
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

      expect(result).toEqual({ ok: false, error: 'provider_cleanup_unverified:worker-2' });
      expect(config.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
      expect(config.active_scale_down).toMatchObject({ phase: 'failed', failure_reason: 'provider_cleanup_unverified:worker-2' });
    } finally {
      if (previousSwitch === undefined) delete process.env.OMC_TEAM_KILL_PANE_TREE;
      else process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
      tmuxSessionMocks.capturePaneProcessTree.mockReset();
      tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    }
  });

  it('reads and signals no pane tree in a scale down without OMC_TEAM_KILL_PANE_TREE', async () => {
    const previousSwitch = process.env.OMC_TEAM_KILL_PANE_TREE;
    delete process.env.OMC_TEAM_KILL_PANE_TREE;
    config = makeConfig({
      state_revision: 4,
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    let killed = false;
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockImplementation(async () => (killed ? 'dead' : 'alive'));
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementationOnce(async () => { killed = true; return { outcome: 'exited', survivors: [] }; });
    tmuxSessionMocks.capturePaneProcessTree.mockReset();
    tmuxSessionMocks.terminatePaneProcessTree.mockReset();
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'done', updated_at: new Date().toISOString() });
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });
    try {
      await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], drainTimeoutMs: 1_000 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      expect(tmuxSessionMocks.capturePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.terminatePaneProcessTree).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledTimes(1);
    } finally {
      if (previousSwitch !== undefined) process.env.OMC_TEAM_KILL_PANE_TREE = previousSwitch;
    }
  });

  it('closes the Herdr pane of a worker whose agent is already dead before scale-down ends', async () => {
    config = makeConfig({
      state_revision: 4,
      tmux_session: 'herdr:w1',
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: 'w1:p1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'w1:p2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
      ],
    });
    // Earlier tests change these mocks (vi.clearAllMocks keeps implementations): the values this test needs are set here,
    // and the previous implementations are put back afterwards so that no later test depends on this one.
    const previousLiveness = tmuxSessionMocks.getWorkerLiveness.getMockImplementation();
    const previousKill = tmuxSessionMocks.killOwnedWorkerPane.getMockImplementation();
    const previousExec = tmuxUtilsMocks.tmuxExec.getMockImplementation();
    const previousLaunch = workerLaunchMocks.loadWorkerLaunchAttempt.getMockImplementation();
    tmuxUtilsMocks.tmuxExec.mockImplementation(() => undefined);
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => ({ outcome: 'exited', survivors: [] }));
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });

    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ provider: 'herdr', paneId: 'w1:p2' }));
    } finally {
      if (previousLiveness) tmuxSessionMocks.getWorkerLiveness.mockImplementation(previousLiveness);
      if (previousKill) tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(previousKill);
      if (previousExec) tmuxUtilsMocks.tmuxExec.mockImplementation(previousExec);
      if (previousLaunch) workerLaunchMocks.loadWorkerLaunchAttempt.mockImplementation(previousLaunch);
      else workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    }
  });

  describe('retired worker record of a scale down', () => {
    let previousHistory: string | undefined;

    beforeEach(() => {
      previousHistory = process.env.OMC_TEAM_HISTORY;
    });

    afterEach(() => {
      if (previousHistory === undefined) delete process.env.OMC_TEAM_HISTORY;
      else process.env.OMC_TEAM_HISTORY = previousHistory;
    });

    /** Forces out worker-2 of the Herdr fixture above; the mock implementations are put back afterwards. */
    async function scaleDownHerdrWorker2(): Promise<unknown> {
      config = makeConfig({
        state_revision: 4,
        tmux_session: 'herdr:w1',
        worker_count: 2,
        workers: [
          { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: 'w1:p1' },
          { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'w1:p2', worktree_branch: 'omc/demo-team/worker-2', worker_cli: 'claude',
            launch_attempt_id: 'attempt-2', launch_descriptor: FIXTURE_LAUNCH_DESCRIPTOR },
        ],
      });
      const previousLiveness = tmuxSessionMocks.getWorkerLiveness.getMockImplementation();
      const previousKill = tmuxSessionMocks.killOwnedWorkerPane.getMockImplementation();
      const previousExec = tmuxUtilsMocks.tmuxExec.getMockImplementation();
      const previousLaunch = workerLaunchMocks.loadWorkerLaunchAttempt.getMockImplementation();
      tmuxUtilsMocks.tmuxExec.mockImplementation(() => undefined);
      tmuxSessionMocks.getWorkerLiveness.mockReset();
      tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
      tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => ({ outcome: 'exited', survivors: [] }));
      workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
      workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
        attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
      });
      try {
        return await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
          { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
      } finally {
        if (previousLiveness) tmuxSessionMocks.getWorkerLiveness.mockImplementation(previousLiveness);
        if (previousKill) tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(previousKill);
        if (previousExec) tmuxUtilsMocks.tmuxExec.mockImplementation(previousExec);
        if (previousLaunch) workerLaunchMocks.loadWorkerLaunchAttempt.mockImplementation(previousLaunch);
        else workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
      }
    }

    it('keeps the branch and the provider of the worker a scale down removes', async () => {
      process.env.OMC_TEAM_HISTORY = '1';
      const result = await scaleDownHerdrWorker2();

      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
      const record = JSON.parse(
        await readFile(join(teamStateRoot(cwd, 'demo-team'), 'retired-workers', 'worker-2.json'), 'utf-8'),
      );
      expect(record).toMatchObject({ name: 'worker-2', provider: 'claude', branch: 'omc/demo-team/worker-2' });
    });

    it('still scales the worker down when its retired record cannot be written', async () => {
      process.env.OMC_TEAM_HISTORY = '1';
      mkdirSync(teamStateRoot(cwd, 'demo-team'), { recursive: true });
      writeFileSync(join(teamStateRoot(cwd, 'demo-team'), 'retired-workers'), 'not a directory');
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const result = await scaleDownHerdrWorker2();

        expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
        expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toContain(
          '[team/scaling] retired worker not recorded:',
        );
      } finally {
        stderr.mockRestore();
      }
    });
  });

  it.skipIf(process.platform === 'win32')('removes a scaled-down container worker by its container name and keeps the host worker', async () => {
    // The fake docker lives in <cwd>/bin; that directory goes first on PATH so the runtime resolves it, and PATH is restored after the test.
    // vi.importActual gives the real model-contract module: the mocked clearResolvedPathCache would leave the real path cache filled.
    const previousPath = process.env.PATH;
    const actualModelContract = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    actualModelContract.clearResolvedPathCache();
    process.env.PATH = `${join(cwd, 'bin')}${delimiter}${previousPath ?? ''}`;
    onTestFinished(() => {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      actualModelContract.clearResolvedPathCache();
    });
    // Fake docker on disk: it appends its argv to a log, so the test sees exactly which runtime calls scale-down made.
    const dockerLog = join(cwd, 'docker.log');
    const fakeDocker = join(cwd, 'bin', 'docker');
    await mkdir(join(cwd, 'bin'), { recursive: true });
    await writeFile(fakeDocker, `#!/bin/sh\necho "$@" >> '${dockerLog}'\n`, 'utf-8');
    await chmod(fakeDocker, 0o755);
    const containerName = containerNameFor('demo-team', 'worker-2', cwd);
    config = makeConfig({
      state_revision: 4,
      tmux_session: 'herdr:w1',
      worker_count: 2,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: 'w1:p1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: 'w1:p2', worker_cli: 'claude',
          launch_attempt_id: 'attempt-2',
          launch_descriptor: { schema_version: 1, provider: 'claude', model: null, binary: fakeDocker, args: ['run', '--name', containerName] } },
      ],
    });
    // Same mock setup as the Herdr scale-down test above; the previous implementations are put back afterwards.
    const previousLiveness = tmuxSessionMocks.getWorkerLiveness.getMockImplementation();
    const previousKill = tmuxSessionMocks.killOwnedWorkerPane.getMockImplementation();
    const previousExec = tmuxUtilsMocks.tmuxExec.getMockImplementation();
    const previousLaunch = workerLaunchMocks.loadWorkerLaunchAttempt.getMockImplementation();
    tmuxUtilsMocks.tmuxExec.mockImplementation(() => undefined);
    tmuxSessionMocks.getWorkerLiveness.mockReset();
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(async () => ({ outcome: 'exited', survivors: [] }));
    workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    workerLaunchMocks.loadWorkerLaunchAttempt.mockResolvedValue({
      attempt_id: 'attempt-loaded', currentPath: '/tmp/current', decisionPath: '/tmp/decision', startedPath: '/tmp/started',
    });

    try {
      const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'], force: true },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, removedWorkers: ['worker-2'] });
      // Without the removeWorkerContainer call in scale-down the log is missing and this assertion fails.
      const dockerCalls = (await readFile(dockerLog, 'utf-8').catch(() => '')).trim().split('\n').filter(Boolean);
      expect(dockerCalls).toEqual([`rm -f ${containerName}`]);
    } finally {
      if (previousLiveness) tmuxSessionMocks.getWorkerLiveness.mockImplementation(previousLiveness);
      if (previousKill) tmuxSessionMocks.killOwnedWorkerPane.mockImplementation(previousKill);
      if (previousExec) tmuxUtilsMocks.tmuxExec.mockImplementation(previousExec);
      if (previousLaunch) workerLaunchMocks.loadWorkerLaunchAttempt.mockImplementation(previousLaunch);
      else workerLaunchMocks.loadWorkerLaunchAttempt.mockReset();
    }
  });
});
