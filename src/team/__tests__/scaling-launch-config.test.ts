import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'fs/promises';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import type { CliAgentType } from '../model-contract.js';
import type { ReturnReleasedWorkerResult } from '../state/tasks.js';
import type { TeamConfig, TmuxServerIdentity } from '../types.js';
import type { PaneProcessTree, PaneTreeTermination } from '../tmux-session.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';
import { absPath, teamStateRoot, TeamPaths } from '../state-paths.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstanceUnderLock,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';

const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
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
  teamReturnTasksOfReleasedWorker: vi.fn(async (_teamName: string, workerName: string): Promise<ReturnReleasedWorkerResult> => ({ ok: true, taskIds: [`${workerName}-task`] })),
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

/**
 * The real worktree creation makes the worker directory, and the push guard reads it (git -C), so the mock makes it too.
 */
function createWorkerWorktreeDir(root: string): string {
  const path = join(resolve(root), '.omc', 'team', 'demo-team', 'worktrees', 'worker-1');
  mkdirSync(path, { recursive: true });
  return path;
}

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
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup()),
}));

vi.mock('../model-contract.js', async (importOriginal) => ({
  assertSandboxAllowsWorktreeFlow: vi.fn(),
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
  teamReturnTasksOfReleasedWorker: teamOpsMocks.teamReturnTasksOfReleasedWorker,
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

import { installCustomProviders } from '../custom-providers.js';
import { scaleDown, scaleUp } from '../scaling.js';

describe('scaleUp launch config', () => {
  let cwd: string;
  let config: TeamConfig;
  let previousStateDir: string | undefined;
  const launchMetadata = {
    worker_cli: 'codex' as const,
    launch_attempt_id: 'attempt-1',
    launch_descriptor: { schema_version: 1 as const, provider: 'codex' as const, model: null,
      binary: '/usr/bin/codex', args: [] },
  };

  function makeConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
    const base: TeamConfig = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'claude',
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

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-scaling-launch-config-'));
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(await realpath(cwd), '.omc-state');

    vi.clearAllMocks();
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
      const config = await teamOpsMocks.teamReadConfig() as TeamConfig | null;
      monitorMocks.currentConfig = config;
      return config ? { config, stateRevision: config.state_revision ?? 0 } : null;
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
    modelContractMocks.getWorkerEnv.mockImplementation((teamName: string, workerName: string, agentType: string) => ({
      OMC_TEAM_WORKER: `${teamName}/${workerName}`,
      OMC_TEAM_NAME: teamName,
      OMC_WORKER_AGENT_TYPE: agentType,
    }));
    tmuxSessionMocks.waitForPaneReady.mockResolvedValue(undefined);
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

  it('gives a codex scale-up worker git a core.hooksPath that points at its push guard', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex', 'exec']);

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    const calls = tmuxSessionMocks.spawnOwnedWorkerInPane.mock.calls;
    const envVars = (calls[calls.length - 1]?.[2] as unknown as { envVars: Record<string, string> }).envVars;
    // The guard entry is appended last, so git reads it last (last one wins).
    const last = Number(envVars.GIT_CONFIG_COUNT) - 1;
    expect(envVars[`GIT_CONFIG_KEY_${last}`]).toBe('core.hooksPath');
    expect(envVars[`GIT_CONFIG_VALUE_${last}`]).toBe(
      join(teamStateRoot(cwd, 'demo-team'), 'external-push-guard', 'worker-1'),
    );
  });

  it.each([
    ['codex', ['/usr/bin/codex', 'exec', '--dangerously-bypass-approvals-and-sandbox']],
    ['gemini', ['/usr/bin/gemini', '--approval-mode', 'yolo']],
  ] as const)('uses model-contract launch argv for %s scale-up workers', async (
    agentType: CliAgentType,
    workerArgv: readonly string[],
  ) => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(workerArgv);

    const result = await scaleUp(
      'demo-team',
      1,
      agentType,
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1, nextWorkerIndex: 2 });
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(agentType, {
      teamName: 'demo-team',
      workerName: 'worker-1',
      cwd: resolve(cwd),
      leaderCwd: resolve(cwd),
      resolvedBinaryPath: workerArgv[0],
      stateRoot: teamStateRoot(cwd, 'demo-team'),
    });
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'demo-session:0',
      expect.objectContaining({ paneId: '%12', providerTarget: 'demo-session:0' }),
      expect.objectContaining({
        teamName: 'demo-team',
        workerName: 'worker-1',
        instanceId: TEAM_INSTANCE_ID,
        launchBinary: workerArgv[0],
        launchArgs: workerArgv.slice(1),
        provider: agentType,
        envVars: expect.objectContaining({
          OMC_TEAM_WORKER: 'demo-team/worker-1',
          OMC_TEAM_NAME: 'demo-team',
          OMC_WORKER_AGENT_TYPE: agentType,
          OMC_TEAM_STATE_ROOT: teamStateRoot(cwd, 'demo-team'),
          OMC_TEAM_LEADER_CWD: resolve(cwd),
        }),
      }),
    );
    const reservation = monitorMocks.saveTeamConfigAtRevision.mock.calls
      .map(([candidate]) => candidate as TeamConfig)
      .find(candidate => candidate.workers.some(worker => worker.name === 'worker-1' && worker.operational_state === 'starting'));
    expect(reservation).toBeDefined();
    expect(reservation!.active_scale_up).toEqual(expect.objectContaining({ phase: 'effects' }));
    expect(reservation!.workers[0]).toMatchObject({ worker_cli: agentType, operational_state: 'starting',
      launch_descriptor: { schema_version: 1, provider: agentType, model: null,
        binary: workerArgv[0], args: workerArgv.slice(1) } });
    const splitIndex = tmuxSessionMocks.splitTeamWorkerPaneWithEvidence.mock.invocationCallOrder[0] ?? -1;
    expect(splitIndex).toBeGreaterThanOrEqual(0);
    expect(monitorMocks.saveTeamConfigAtRevision.mock.invocationCallOrder.find((_, index) => {
      const candidate = monitorMocks.saveTeamConfigAtRevision.mock.calls[index]?.[0] as TeamConfig;
      return candidate.workers.some(worker => worker.name === 'worker-1' && worker.operational_state === 'starting');
    })!).toBeLessThan(splitIndex);
  });

  it('gives a scale-up worker of a role with a CLI account its CLI home, kept on the worker', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex', 'exec']);
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: {
            provider: 'codex', model: 'codex-snapshot-model', agent: 'executor',
            cliHome: { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' },
          },
          fallback: { provider: 'claude', model: '', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: undefined,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'demo-session:0',
      expect.objectContaining({ paneId: '%12', providerTarget: 'demo-session:0' }),
      expect.objectContaining({
        envVars: expect.objectContaining({ CODEX_HOME: '/home/tester/.codex-2' }),
      }),
    );
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith('codex', expect.objectContaining({
      cliHome: { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' },
    }));
    const reservation = monitorMocks.saveTeamConfigAtRevision.mock.calls
      .map(([candidate]) => candidate as TeamConfig)
      .find(candidate => candidate.workers.some(worker => worker.name === 'worker-1' && worker.operational_state === 'starting'));
    expect(reservation!.workers[0]).toMatchObject({
      cli_home: { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' },
    });
    const activeWorker = teamOpsMocks.teamWriteWorkerIdentity.mock.calls
      .map(call => call[2] as { name?: string; cli_home?: unknown })
      .find(worker => worker.name === 'worker-1');
    expect(activeWorker?.cli_home).toEqual({ account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' });
  });

  it('gives a scale-up read-role worker its role and its protocol files, with no worktree', async () => {
    const { getWorkerEnv } = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.getWorkerEnv.mockImplementation(getWorkerEnv);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude']);
    config = makeConfig({ agent_type: 'claude' });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'architect' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      'demo-session:0',
      expect.anything(),
      expect.objectContaining({ envVars: expect.objectContaining({ OMC_TEAM_ROLE: 'architect' }) }),
    );
    const workerDir = join(teamStateRoot(cwd, 'demo-team'), 'workers', 'worker-1');
    expect(JSON.parse(await readFile(join(workerDir, 'status.json'), 'utf-8'))).toEqual({ state: 'unknown', updated_at: '' });
    expect(JSON.parse(await readFile(join(workerDir, 'shutdown-ack.json'), 'utf-8')).status).toBe('pending');
    expect(await readFile(join(workerDir, 'AGENTS.md'), 'utf-8')).toContain(`Edit ${join(workerDir, 'status.json')}`);
  });

  it('rejects scale-up with an invalid permission switch before any worker is launched', async () => {
    const previous = process.env.OMC_TEAM_WORKER_PERMISSIONS;
    process.env.OMC_TEAM_WORKER_PERMISSIONS = 'yolo';
    try {
      const result = await scaleUp(
        'demo-team',
        1,
        'claude',
        [{ subject: 'demo', description: 'demo task' }],
        cwd,
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
      );

      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('OMC_TEAM_WORKER_PERMISSIONS') });
      expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.OMC_TEAM_WORKER_PERMISSIONS;
      else process.env.OMC_TEAM_WORKER_PERMISSIONS = previous;
    }
  });

  it('passes the immutable team defaults to scale-up resolution', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue('composer-2.5');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/cursor', '--model', 'composer-2.5']);
    config = makeConfig({
      external_models_defaults: { cursorModel: 'composer-2.5' },
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'cursor',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.resolveDefaultWorkerModel).toHaveBeenCalledWith(
      'cursor',
      {},
      { cursorModel: 'composer-2.5' },
    );
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'cursor',
      expect.objectContaining({ model: 'composer-2.5' }),
    );
  });

  it('preserves Claude model environment when external defaults are empty', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue('claude-env-model');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude', '--model', 'claude-env-model']);
    config = makeConfig({ external_models_defaults: {} });
    const env = {
      OMC_TEAM_SCALING_ENABLED: '1',
      ANTHROPIC_MODEL: 'claude-env-model',
    } as NodeJS.ProcessEnv;

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      env,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.resolveDefaultWorkerModel).toHaveBeenCalledWith('claude', env, {});
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ model: 'claude-env-model' }),
    );
  });

  it('does not apply the implicit Claude snapshot to an explicitly typed external worker', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue('codex-config-model');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex', '--model', 'codex-config-model']);
    config = makeConfig({
      resolved_routing: {
        executor: { primary: { provider: 'claude', model: '', agent: 'executor' }, fallback: { provider: 'claude', model: '', agent: 'executor' } },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: [],
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.resolveDefaultWorkerModel).toHaveBeenCalledWith(
      'codex',
      expect.anything(),
      undefined,
    );
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ model: 'codex-config-model' }),
    );
  });

  it('preserves an external configured route when an older team has no routing-role metadata', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue('gemini-config-model');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/gemini', '--model', 'gemini-snapshot-model']);
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: { provider: 'gemini', model: 'gemini-snapshot-model', agent: 'executor' },
          fallback: { provider: 'claude', model: '', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: undefined,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'gemini',
      expect.objectContaining({ model: 'gemini-snapshot-model' }),
    );
  });

  it('preserves a Claude configured route when an older team has no routing-role metadata', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude', '--model', 'legacy-claude-model']);
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: { provider: 'claude', model: 'legacy-claude-model', agent: 'executor' },
          fallback: { provider: 'claude', model: 'legacy-claude-model', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: undefined,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'claude',
      expect.objectContaining({ model: 'legacy-claude-model' }),
    );
  });

  it('rolls a scale-up back when the stored route names a provider that is not registered', async () => {
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: { provider: 'mycli', model: 'mycli-model', agent: 'executor' },
          fallback: { provider: 'claude', model: '', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: undefined,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toEqual({
      ok: false,
      error: 'Routed provider mycli for worker-1 is not a registered team provider',
    });
    expect(tmuxSessionMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('starts a scale-up worker on a custom provider the team routes to', async () => {
    const configHome = join(cwd, 'config');
    await mkdir(join(configHome, 'claude-omc'), { recursive: true });
    await writeFile(
      join(configHome, 'claude-omc', 'config.jsonc'),
      JSON.stringify({ team: { customProviders: { mycli: { binary: 'mycli' } } } }),
    );
    vi.stubEnv('XDG_CONFIG_HOME', configHome);
    vi.stubEnv('OMC_TEAM_CUSTOM_PROVIDERS', '1');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/mycli', '--model', 'mycli-model']);
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: { provider: 'mycli', model: 'mycli-model', agent: 'executor' },
          fallback: { provider: 'claude', model: '', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: undefined,
    });

    try {
      const result = await scaleUp(
        'demo-team',
        1,
        'codex',
        [{ subject: 'demo', description: 'demo task', owner: 'worker-1', role: 'executor' }],
        cwd,
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
      );

      expect(result).toMatchObject({ ok: true });
      expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
        'mycli',
        expect.objectContaining({ model: 'mycli-model' }),
      );
    } finally {
      vi.unstubAllEnvs();
      installCustomProviders({});
    }
  });

  it('keeps the caller provider when the owned task has no explicit role', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue('codex-config-model');
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex', '--model', 'codex-config-model']);
    config = makeConfig({
      resolved_routing: {
        executor: {
          primary: { provider: 'gemini', model: 'gemini-snapshot-model', agent: 'executor' },
          fallback: { provider: 'claude', model: '', agent: 'executor' },
        },
      } as TeamConfig['resolved_routing'],
      resolved_routing_roles: ['executor'],
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'implement the executor task', description: 'write code', owner: 'worker-1' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ model: 'codex-config-model' }),
    );
  });

  it('does not adopt a newly introduced environment default after an empty snapshot', async () => {
    modelContractMocks.resolveDefaultWorkerModel.mockReturnValue(undefined);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/cursor']);
    config = makeConfig({ external_models_defaults: {} });

    const result = await scaleUp(
      'demo-team',
      1,
      'cursor',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      {
        OMC_TEAM_SCALING_ENABLED: '1',
        OMC_CURSOR_DEFAULT_MODEL: 'introduced-after-start',
      } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true });
    expect(modelContractMocks.resolveDefaultWorkerModel).toHaveBeenCalledWith('cursor', {}, {});
    expect(modelContractMocks.buildWorkerArgv.mock.calls[0]?.[1]).not.toHaveProperty('model');
  });

  it.each([
    ["relative", "Resolved CLI binary 'codex' to relative path"],
    ["untrusted", "Resolved CLI binary 'codex' to untrusted location: /tmp/shadow/codex"],
    ["missing", "CLI binary 'codex' not found in PATH"],
  ])('fails %s scale-up provider preflight before worker side effects', async (_case, reason) => {
    modelContractMocks.resolveValidatedBinaryPath.mockImplementationOnce(() => { throw new Error(reason); });
    const result = await scaleUp('demo-team', 1, 'codex', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
    expect(result).toEqual({ ok: false, error: `Failed strict provider preflight for worker-1 (codex): ${reason}` });
    expect(tmuxSessionMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(gitWorktreeMocks.ensureWorkerWorktree).not.toHaveBeenCalled();
    expect(teamOpsMocks.teamWriteWorkerIdentity).not.toHaveBeenCalled();
    expect(existsSync(join(resolve(cwd), '.omc', 'state', 'team', 'demo-team', 'workers', 'worker-1'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a scale-up whose worker binary was replaced between preflight and spawn', async () => {
    vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
    try {
      const binDir = join(cwd, 'bin');
      await mkdir(binDir, { recursive: true });
      const binaryPath = join(binDir, 'codex');
      await writeFile(binaryPath, '#!/bin/sh\nexit 0\n');
      await chmod(binaryPath, 0o755);
      await chmod(binDir, 0o755);
      modelContractMocks.resolveValidatedBinaryPath.mockReturnValueOnce(binaryPath);
      // The binary is swapped after preflight and before the recheck that precedes the pane split.
      modelContractMocks.buildWorkerArgv.mockImplementationOnce(() => {
        writeFileSync(`${binaryPath}.new`, '#!/bin/sh\nexit 1\n');
        chmodSync(`${binaryPath}.new`, 0o755);
        renameSync(`${binaryPath}.new`, binaryPath);
        return [binaryPath];
      });

      const result = await scaleUp('demo-team', 1, 'codex', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

      expect(result).toEqual(expect.objectContaining({
        ok: false,
        error: expect.stringContaining('worker_binary_attestation_failed:codex:binary_replaced'),
      }));
      expect(tmuxSessionMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
      expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('starts a scale-up whose attested binary is unchanged', async () => {
    vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
    try {
      const binDir = join(cwd, 'bin');
      await mkdir(binDir, { recursive: true });
      const binaryPath = join(binDir, 'codex');
      await writeFile(binaryPath, '#!/bin/sh\nexit 0\n');
      await chmod(binaryPath, 0o755);
      await chmod(binDir, 0o755);
      modelContractMocks.resolveValidatedBinaryPath.mockReturnValueOnce(binaryPath);
      modelContractMocks.buildWorkerArgv.mockReturnValue([binaryPath]);

      const result = await scaleUp('demo-team', 1, 'codex', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      expect(tmuxSessionMocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('attests the container runtime the pane runs, not the provider, on a container scale-up', async () => {
    // The runtime lives outside the system temp dir: the CLI path check refuses temp locations.
    const runtimeDir = await mkdtemp(join(process.cwd(), '.scale-attest-runtime-'));
    vi.stubEnv('OMC_WORKER_BINARY_ATTEST', '1');
    vi.stubEnv('PATH', [runtimeDir, process.env.PATH ?? ''].join(':'));
    try {
      const dockerPath = join(runtimeDir, 'docker');
      await writeFile(dockerPath, '#!/bin/sh\nexit 0\n');
      await chmod(dockerPath, 0o755);
      const result = await scaleUp('demo-team', 1, 'codex', [{ subject: 'demo', description: 'demo task' }], cwd,
        { OMC_TEAM_SCALING_ENABLED: '1', OMC_TEAM_EXECUTION_BACKEND: 'docker', OMC_TEAM_CONTAINER_IMAGE: 'img:1' } as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true });
      const spawned = tmuxSessionMocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as
        { launchBinary?: string; binaryAttestation?: { path?: string } } | undefined;
      expect(spawned?.launchBinary).toBe(dockerPath);
      expect(spawned?.binaryAttestation?.path).toBe(spawned?.launchBinary);
    } finally {
      vi.unstubAllEnvs();
      await rm(runtimeDir, { recursive: true, force: true });
    }
  });

  it('rejects scale-up before external effects when recovery is already reserved', async () => {
    config = makeConfig({ state_revision: 4, next_worker_index: 2,
      active_recovery: { request_id: 'request-1', recovery_id: 'recovery-1', worker_name: 'worker-1', owner_epoch: 1,
        owner_nonce: 'owner-1', phase: 'reserved', state_revision: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString() } });
    const result = await scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxSessionMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('rejects scale-down while an unverifiable scale-up reservation is active', async () => {
    config = makeConfig({ state_revision: 4, worker_count: 2, next_worker_index: 3,
      workers: [
        { name: 'worker-1', index: 1, role: 'claude', assigned_tasks: [], pane_id: '%1' },
        { name: 'worker-2', index: 2, role: 'claude', assigned_tasks: [], pane_id: '%2' },
      ],
      active_scale_up: {
        operation_id: 'scale-up-1', phase: 'effects', pid: 999_999, instance_id: TEAM_INSTANCE_ID,
        process_started_at: 'malformed', state_revision: 4, created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      },
    });
    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-2'] },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);
    expect(result).toEqual({ ok: false, error: 'team_mutation_busy' });
    expect(tmuxSessionMocks.killWorkerPanes).not.toHaveBeenCalled();
  });

  it('rolls back a pending worktree when scale-up fails before worker config is saved', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    config = makeConfig({
      agent_type: 'codex',
      team_state_root: teamStateRoot(cwd, 'demo-team'),
      worktree_mode: 'named',
    });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });
    tmuxSessionMocks.spawnOwnedWorkerInPane.mockRejectedValueOnce(new Error('boom'));
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false });
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-1', resolve(cwd));
  });

  it('rolls back a pending worktree when root overlay installation fails', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    config = makeConfig({
      agent_type: 'codex',
      team_state_root: teamStateRoot(cwd, 'demo-team'),
      worktree_mode: 'named',
    });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });
    gitWorktreeMocks.installWorktreeRootAgents.mockImplementationOnce(() => {
      throw new Error('agents_dirty');
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Failed to install worker overlay') });
    expect(gitWorktreeMocks.removeWorkerWorktree).toHaveBeenCalledWith('demo-team', 'worker-1', resolve(cwd));
    expect(tmuxSessionMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  // A worktree worker of a host scale-up gets the leader cwd in its argv, so the sandbox grants the team state root it writes to.
  it('passes the leader cwd to the argv of a host scale-up worktree worker', async () => {
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    config = makeConfig({ agent_type: 'codex', worktree_mode: 'named' });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', OMC_SANDBOX_MODE: 'workspace-write' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    expect(modelContractMocks.buildWorkerArgv).toHaveBeenCalledWith(
      'codex',
      expect.objectContaining({ leaderCwd: cwd, sandboxMode: 'workspace-write' }),
    );
  });

  // The team PR flow is the team's stored decision: a scale-up worker gets the flag in its pane env and the publish step in its overlay
  // only when the team stored the base branch, whatever the caller's environment says.
  it.each([
    ['stored on, caller off', 'main', {}, '1'],
    ['stored off, caller on', undefined, { OMC_TEAM_PR_FLOW: '1' }, undefined],
  ] as const)('a scale-up worker follows the stored PR flow (%s)', async (_label, baseBranch, callerEnv, expectedFlag) => {
    const { getWorkerEnv } = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.getWorkerEnv.mockImplementation(getWorkerEnv);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    config = makeConfig({
      agent_type: 'codex',
      worktree_mode: 'named',
      ...(baseBranch === undefined ? {} : { pr_flow_base_branch: baseBranch }),
    });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1', ...callerEnv } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    const spawned = tmuxSessionMocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as unknown as { envVars: Record<string, string | undefined> } | undefined;
    expect(spawned?.envVars.OMC_TEAM_PR_FLOW).toBe(expectedFlag);
    const overlay = gitWorktreeMocks.installWorktreeRootAgents.mock.calls[0]?.[4] as string | undefined;
    expect(overlay).toBeDefined();
    expect(overlay!.includes('gh pr create --fill --base main')).toBe(baseBranch !== undefined);
  });

  it.each([
    ['with the push guard under the stored PR flow', 'main', 'core.hooksPath'],
    ['without the push guard outside the PR flow', undefined, undefined],
  ] as const)('starts a claude scale-up worker %s', async (_label, baseBranch, expectedKey) => {
    const { getWorkerEnv } = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.getWorkerEnv.mockImplementation(getWorkerEnv);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/claude']);
    config = makeConfig({
      agent_type: 'claude',
      worktree_mode: 'named',
      ...(baseBranch === undefined ? {} : { pr_flow_base_branch: baseBranch }),
    });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'claude',
      [{ subject: 'demo', description: 'demo task' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    const spawned = tmuxSessionMocks.spawnOwnedWorkerInPane.mock.calls[0]?.[2] as unknown as { envVars: Record<string, string | undefined> };
    expect(spawned.envVars.GIT_CONFIG_KEY_0).toBe(expectedKey);
  });

  // A reviewer judges and does not publish, also when it is added by scale-up: the stored base branch does not give it the publication step.
  it('a scale-up reviewer worker gets no publication step in its overlay under the stored PR flow', async () => {
    const { getWorkerEnv } = await vi.importActual<typeof import('../model-contract.js')>('../model-contract.js');
    modelContractMocks.getWorkerEnv.mockImplementation(getWorkerEnv);
    modelContractMocks.buildWorkerArgv.mockReturnValue(['/usr/bin/codex']);
    config = makeConfig({
      agent_type: 'codex',
      worktree_mode: 'named',
      pr_flow_base_branch: 'main',
    });
    gitWorktreeMocks.ensureWorkerWorktree.mockReturnValue({
      path: createWorkerWorktreeDir(cwd),
      branch: 'omc-team/demo-team/worker-1',
      workerName: 'worker-1',
      teamName: 'demo-team',
      createdAt: new Date().toISOString(),
      repoRoot: resolve(cwd),
      mode: 'named',
      detached: false,
      created: true,
      reused: false,
    });

    const result = await scaleUp(
      'demo-team',
      1,
      'codex',
      // The owner and the role are set: the worker's role is read from its owned task (see scaleUpOwned), not from the subject text.
      [{ subject: 'review', description: 'read the change and judge it', owner: 'worker-1', role: 'critic' }],
      cwd,
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, newWorkerCount: 1 });
    const overlay = gitWorktreeMocks.installWorktreeRootAgents.mock.calls[0]?.[4] as string | undefined;
    expect(overlay).toBeDefined();
    expect(overlay).not.toContain('**Publish**');
    expect(overlay).not.toContain('gh pr create');
    expect(overlay).not.toContain('PR: <url>');
  });

  it('restores managed overlays for reused worktrees during scale-down without deleting them', async () => {
    const config = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: 2,
      max_workers: 20,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', worktree_path: join(resolve(cwd), 'reuse'), worktree_created: false, ...launchMetadata },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
      ],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      next_task_id: 2,
      next_worker_index: 3,
      leader_pane_id: '%0',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      team_state_root: teamStateRoot(cwd, 'demo-team'),
    };
    teamOpsMocks.teamReadConfig.mockResolvedValue(config);
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');

    const result = await scaleDown(
      'demo-team',
      cwd,
      { workerNames: ['worker-1'], drainTimeoutMs: 0 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-1'], newWorkerCount: 1 });
    expect(gitWorktreeMocks.prepareWorkerWorktreeForRemoval).toHaveBeenCalledWith('demo-team', 'worker-1', resolve(cwd), join(resolve(cwd), 'reuse'));
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ attempt_id: 'attempt-loaded' }),
      'scale_down',
      expect.any(Function),
      expect.any(Function), // the read of the pane tree at the fence
    );
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
  });



  it('preserves pane and state when scale-down launch ownership is not accepted', async () => {
    const current = makeConfig({
      worker_count: 2,
      next_worker_index: 3,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', ...launchMetadata },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
      ],
    });
    teamOpsMocks.teamReadConfig.mockResolvedValue(current);
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt.mockResolvedValueOnce(false);

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 0 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: false, error: 'provider_cleanup_unverified:worker-1' });
    expect(workerLaunchMocks.retireAndCleanupCurrentWorkerLaunchAttempt).toHaveBeenCalled();
    expect(tmuxSessionMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(monitorMocks.currentConfig?.workers.map(worker => worker.name)).toEqual(['worker-1', 'worker-2']);
  });

  it('keeps reused worktree worker tracked if post-drain cleanup safety fails', async () => {
    const config = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: 2,
      max_workers: 20,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', worktree_path: join(resolve(cwd), 'reuse'), worktree_created: false, ...launchMetadata },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
      ],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      next_task_id: 2,
      next_worker_index: 3,
      leader_pane_id: '%0',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      team_state_root: teamStateRoot(cwd, 'demo-team'),
    };
    teamOpsMocks.teamReadConfig.mockResolvedValue(config);
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('dead');
    gitWorktreeMocks.prepareWorkerWorktreeForRemoval.mockImplementationOnce(() => {
      throw new Error('worktree_dirty: preserving dirty worker worktree');
    });

    const result = await scaleDown(
      'demo-team',
      cwd,
      { workerNames: ['worker-1'], drainTimeoutMs: 0 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('worktree_dirty') });
    expect(gitWorktreeMocks.prepareWorkerWorktreeForRemoval).toHaveBeenCalledWith('demo-team', 'worker-1', resolve(cwd), join(resolve(cwd), 'reuse'));
    expect(monitorMocks.saveTeamConfig).not.toHaveBeenCalled();
  });

  it('preserves worktree and config when target pane remains alive after kill request', async () => {
    const config = {
      name: 'demo-team',
      instance_id: TEAM_INSTANCE_ID,
      tmux_server_identity: tmuxSessionMocks.tmuxServerIdentity,
      task: 'demo',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: 2,
      max_workers: 20,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', worktree_path: join(resolve(cwd), 'created'), worktree_created: true, ...launchMetadata },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
      ],
      created_at: new Date().toISOString(),
      tmux_session: 'demo-session:0',
      next_task_id: 2,
      next_worker_index: 3,
      leader_pane_id: '%0',
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      team_state_root: teamStateRoot(cwd, 'demo-team'),
    };
    teamOpsMocks.teamReadConfig.mockResolvedValue(config);
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
    tmuxSessionMocks.getWorkerLiveness.mockResolvedValue('alive');

    const result = await scaleDown(
      'demo-team',
      cwd,
      { workerNames: ['worker-1'], drainTimeoutMs: 0 },
      { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv,
    );

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('pane_still_alive') });
    expect(tmuxSessionMocks.killOwnedWorkerPane).toHaveBeenCalled();
    expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
    expect(monitorMocks.saveTeamConfig).not.toHaveBeenCalled();
  });

  it('scales down without OMC_TEAM_SCALING_ENABLED, while scale up stays gated', async () => {
    await expect(scaleUp('demo-team', 1, 'claude', [{ subject: 'demo', description: 'demo task' }], cwd,
      {} as NodeJS.ProcessEnv)).rejects.toThrow('Dynamic scaling is disabled');

    teamOpsMocks.teamReadConfig.mockResolvedValue(makeConfig({
      worker_count: 2,
      next_worker_index: 3,
      workers: [
        { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', ...launchMetadata },
        { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
      ],
    }));
    teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });

    const result = await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 0 }, {} as NodeJS.ProcessEnv);

    expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-1'], newWorkerCount: 1 });
  });

  describe('release of a worker', () => {
    it('keeps the dirty worktree of a released worker, removes the worker, gives its tasks back and writes the archive', async () => {
      teamOpsMocks.teamReadConfig.mockResolvedValue(makeConfig({
        worker_count: 2,
        next_worker_index: 3,
        workers: [
          { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1',
            worktree_path: join(resolve(cwd), 'reuse'), worktree_created: false,
            worktree_branch: 'omc-team/demo-team/worker-1', ...launchMetadata },
          { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
        ],
      }));
      teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
      gitWorktreeMocks.prepareWorkerWorktreeForRemoval.mockImplementationOnce(() => {
        throw new Error('worktree_dirty: preserving dirty worker worktree');
      });

      const result = await scaleDown('demo-team', cwd,
        { workerNames: ['worker-1'], drainTimeoutMs: 0, release: true }, {} as NodeJS.ProcessEnv);

      expect(result).toEqual({
        ok: true,
        removedWorkers: ['worker-1'],
        newWorkerCount: 1,
        keptWorktrees: [{
          worker: 'worker-1',
          path: join(resolve(cwd), 'reuse'),
          branch: 'omc-team/demo-team/worker-1',
          reason: 'worktree_dirty',
        }],
        returnedTaskIds: ['worker-1-task'],
        releaseArchives: [{ worker: 'worker-1', path: expect.stringMatching(/\/releases\/worker-1-[0-9a-f-]+\.json$/) }],
      });
      expect(monitorMocks.currentConfig?.workers.map((worker) => worker.name)).toEqual(['worker-2']);
      expect(gitWorktreeMocks.removeWorkerWorktree).not.toHaveBeenCalled();
      const archive = teamOpsMocks.writeAtomic.mock.calls.find(([path]) => String(path).includes('/releases/worker-1-'));
      expect(String(archive?.[0])).toMatch(/\/releases\/worker-1-[0-9a-f-]+\.json$/);
      expect(JSON.parse(String(archive?.[1]))).toMatchObject({
        schema_version: 1,
        worker: 'worker-1',
        provider: 'codex',
        worktree_path: join(resolve(cwd), 'reuse'),
        worktree_branch: 'omc-team/demo-team/worker-1',
        worktree_kept_reason: 'worktree_dirty',
        returned_task_ids: ['worker-1-task'],
      });
    });

    it('lets a release take the last worker, which a scale down without release still refuses', async () => {
      teamOpsMocks.teamReadConfig.mockResolvedValue(makeConfig({
        worker_count: 1,
        next_worker_index: 2,
        workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', ...launchMetadata }],
      }));
      teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });

      expect(await scaleDown('demo-team', cwd, { workerNames: ['worker-1'], drainTimeoutMs: 0 },
        { OMC_TEAM_SCALING_ENABLED: '1' } as NodeJS.ProcessEnv))
        .toEqual({ ok: false, error: 'Cannot remove all workers — at least 1 must remain' });

      const result = await scaleDown('demo-team', cwd,
        { workerNames: ['worker-1'], drainTimeoutMs: 0, release: true }, {} as NodeJS.ProcessEnv);

      expect(result).toMatchObject({ ok: true, removedWorkers: ['worker-1'], newWorkerCount: 0 });
      expect(monitorMocks.currentConfig?.workers).toEqual([]);
    });

    it('fails with task_release_failed and commits nothing when a task cannot go back to the queue', async () => {
      teamOpsMocks.teamReadConfig.mockResolvedValue(makeConfig({
        worker_count: 2,
        next_worker_index: 3,
        workers: [
          { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], pane_id: '%1', ...launchMetadata },
          { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], pane_id: '%2' },
        ],
      }));
      teamOpsMocks.teamReadWorkerStatus.mockResolvedValue({ state: 'idle', updated_at: new Date().toISOString() });
      teamOpsMocks.teamReturnTasksOfReleasedWorker.mockResolvedValueOnce({ ok: false, taskId: '2' });

      const result = await scaleDown('demo-team', cwd,
        { workerNames: ['worker-1'], drainTimeoutMs: 0, release: true }, {} as NodeJS.ProcessEnv);

      expect(result).toEqual({ ok: false, error: 'task_release_failed:2' });
      expect(monitorMocks.currentConfig?.workers.map((worker) => worker.name)).toEqual(['worker-1', 'worker-2']);
      expect(monitorMocks.currentConfig?.active_scale_down).toMatchObject({
        phase: 'failed',
        failure_reason: 'task_release_failed:2',
      });
      expect(teamOpsMocks.writeAtomic.mock.calls.some(([path]) => String(path).includes('/releases/'))).toBe(false);
    });
  });
});
