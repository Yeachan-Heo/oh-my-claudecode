import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync as createTempDir, readFileSync, readdirSync, realpathSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProcessStartIdentity, isProcessAlive } from '../../platform/process-utils.js';
import { hostBootNow } from '../host-boot.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import type { PaneTreeTermination } from '../tmux-session.js';
import { removeWithPushGuards } from './push-guard-cleanup.js';
import { tmuxExecAsync } from '../../cli/tmux-utils.js';
import { resolveValidatedBinaryPath } from '../model-contract.js';

const paneMocks = vi.hoisted(() => {
  const state: {
    serverIdentity?: { socket_path: string; server_pid: number; process_started_at: string };
    liveness: Map<string, 'alive' | 'dead' | 'unknown'>;
    blockedPane?: string;
  } = { liveness: new Map() };
  return {
  getWorkerLiveness: vi.fn(async (paneId: string) => state.liveness.get(paneId) ?? 'unknown'),
  getOwnedWorkerLiveness: vi.fn(async (ownership: { paneId: string }) => state.liveness.get(ownership.paneId) ?? 'unknown'),
  captureOwnedTeamPane: vi.fn(async () => ''),
  workerPaneBelongsToOwnedProviderTarget: vi.fn(async (input: { paneId: string }) => input.paneId !== state.blockedPane),
  observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
  verifyTeamTargetOwnership: vi.fn(async (target: { provider: 'tmux' | 'cmux'; providerTarget: string; paneId: string }) => ({
    kind: 'owned' as const,
    provider: target.provider,
    providerTarget: target.providerTarget,
    recipient: 'worker' as const,
    recipientRole: 'worker' as const,
    paneId: target.paneId,
    ...(state.serverIdentity ? { tmuxServerIdentity: state.serverIdentity } : {}),
  })),
  setPaneLiveness: (paneId: string, value: 'alive' | 'dead' | 'unknown') => { state.liveness.set(paneId, value); },
  clearPaneLiveness: () => { state.liveness.clear(); },
  blockPane: (paneId: string | undefined) => { state.blockedPane = paneId; },
  setServerIdentity: (identity: { socket_path: string; server_pid: number; process_started_at: string }) => {
    state.serverIdentity = identity;
  },
  capturePaneProcessTree: vi.fn(async (_identity: unknown, _paneId: string): Promise<unknown> => null),
  terminatePaneProcessTree: vi.fn(async (_tree: unknown): Promise<PaneTreeTermination> => ({ outcome: 'exited', survivors: [] })),
  splitTeamWorkerPaneWithEvidence: vi.fn(async () => ({ commandSucceeded: true, provider: 'tmux' as const,
    splitTarget: '%0', direction: 'right' as const, rawOutput: '%2\n', stderr: '', paneId: '%2' as string | null,
    ...(state.serverIdentity ? { tmuxServerIdentity: state.serverIdentity } : {}) })),
  spawnWorkerInPane: vi.fn(async (_sessionName: string, _paneId: string, _config: unknown) => { throw new Error('spawn failed --api-key SUPERSECRET after pane creation'); }),
  spawnOwnedWorkerInPane: vi.fn(),
  killTeamPane: vi.fn(async (_paneId: string) => { throw new Error('pane still alive'); }),
  killOwnedWorkerPane: vi.fn(async (_ownership: { paneId: string }): Promise<PaneTreeTermination | null> => null),
  applyMainVerticalLayout: vi.fn(async () => undefined),
  workerPaneBelongsToProviderTarget: vi.fn(async () => true),
  adoptWorkerPaneOwnership: vi.fn(async (input: { provider: 'tmux' | 'cmux'; providerTarget: string; paneId: string }) => ({
    ok: true as const,
    ownership: {
      provider: input.provider,
      providerTarget: input.providerTarget,
      paneId: input.paneId,
      splitTarget: '',
      direction: 'right' as const,
      source: 'adopted' as const,
      evidence: { commandSucceeded: true, provider: input.provider, splitTarget: '', direction: 'right' as const, rawOutput: '', stderr: '', paneId: input.paneId },
      ...(input.provider === 'tmux' && state.serverIdentity ? { tmuxServerIdentity: state.serverIdentity } : {}),
    },
  })),
  };
});

vi.mock('../../cli/tmux-utils.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../cli/tmux-utils.js')>(),
  tmuxExecAsync: vi.fn(async (args: string[]) => ({
    stdout: args.includes('list-panes')
      ? '%0\n%1\n%2\n%9\n%10\n'
      : '',
    stderr: '',
  })),
  tmuxCmdAsync: vi.fn(async (args: string[]) => ({
    stdout: args.includes('#{pid}') ? `${process.pid}\n` : args.includes('#{pane_in_mode}') ? '0\n' : '',
    stderr: '',
  })),
}));
vi.mock('../tmux-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../tmux-session.js')>(),
  ...paneMocks,
}));
vi.mock('../model-contract.js', async importOriginal => ({
  ...await importOriginal<typeof import('../model-contract.js')>(),
  getContract: vi.fn(() => ({})),
  resolveValidatedBinaryPath: vi.fn((agentType?: string) => agentType === 'gemini' ? process.execPath : '/bin/echo'),
  buildWorkerArgv: vi.fn(() => ['/bin/echo']),
  getWorkerEnv: vi.fn(() => ({})),
}));

// Runs once, just before the next team-instance lifecycle lock is taken. A test uses it to change the team state between the
// pre-lock read and the owner election, which is the first lock a recovery takes.
const lockHook = vi.hoisted(() => ({ beforeNext: undefined as (() => void) | undefined }));

vi.mock('../team-instance.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../team-instance.js')>();
  return {
    ...actual,
    withTeamInstanceLifecycleLock: <T>(cwd: string, teamName: string, fn: () => Promise<T> | T, timeoutMs?: number): Promise<T> => {
      const beforeNext = lockHook.beforeNext;
      lockHook.beforeNext = undefined;
      beforeNext?.();
      return actual.withTeamInstanceLifecycleLock(cwd, teamName, fn, timeoutMs);
    },
  };
});

paneMocks.spawnOwnedWorkerInPane.mockImplementation(async (sessionName: string, ownership: { paneId: string }, config: unknown) => {
  await paneMocks.spawnWorkerInPane(sessionName, ownership.paneId, config);
  return { ownership };
});
paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
  await paneMocks.killTeamPane(ownership.paneId);
  return null;
});

import { canonicalRecoveryPayloadHash, readRecoveryOutcome, reserveRecoveryRequest as persistRecoveryRequest } from '../recovery-request-store.js';
import { clearRecoveryPaneSplit, executeRecoverDeadWorkerV2Owner, recordRecoveryPaneSplit } from '../runtime-v2.js';
import {
  activateTeamInstanceUnderLock,
  createTeamInstanceBinding,
  reserveTeamInstance,
  withTeamInstanceLifecycleLock,
} from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { teamCreateTask } from '../team-ops.js';
import {
  awaitWorkerLaunchAcknowledgement,
  awaitWorkerLaunchProviderStarted,
  buildWorkerLaunchBootstrapSpec,
  materializeWorkerLaunchTransport,
  prepareWorkerLaunchAttempt,
  loadCurrentWorkerLaunchAttempt,
  readAndConsumeWorkerLaunchDescriptor,
  runWorkerLaunchBootstrap,
  retireAndCleanupCurrentWorkerLaunchAttempt,
  retireWorkerLaunchAttempt,
  terminateWorkerLaunchProvider,
} from '../worker-launch-ack.js';

function reserveRecoveryRequest(
  stateCwd: string,
  requestId: string,
  payload: Parameters<typeof persistRecoveryRequest>[2],
  recoveryId?: string,
): ReturnType<typeof persistRecoveryRequest> {
  persistFixtureAuthority(payload.teamName, stateCwd);
  return persistRecoveryRequest(stateCwd, requestId, payload, recoveryId);
}

const launchMetadata = { worker_cli: 'claude' as const,
  launch_descriptor: { schema_version: 1 as const, provider: 'claude' as const, model: null,
    binary: '/bin/echo', args: [] } };
const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';

function fixtureTmuxServerIdentity(stateCwd = cwd): { socket_path: string; server_pid: number; process_started_at: string } {
  const processStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture tmux process identity unavailable');
  const identity = {
    socket_path: join(stateCwd, '.omc-fixture-tmux.sock'),
    server_pid: process.pid,
    process_started_at: processStartedAt,
  };
  paneMocks.setServerIdentity(identity);
  return identity;
}

function fixtureManifest(
  config: Record<string, any>,
  serverIdentity: ReturnType<typeof fixtureTmuxServerIdentity>,
  existing: Record<string, any> = {},
): Record<string, any> {
  const workers = Array.isArray(config.workers)
    ? config.workers.map((worker: Record<string, any>) => ({
      role: worker.role ?? worker.worker_cli ?? config.agent_type ?? 'worker',
      assigned_tasks: worker.assigned_tasks ?? [],
      ...worker,
    }))
    : [];
  return {
    ...existing,
    schema_version: 2,
    state_revision: config.state_revision,
    name: config.name,
    instance_id: config.instance_id,
    tmux_server_identity: serverIdentity,
    task: config.task ?? '',
    leader: { session_id: `${config.name}:0`, worker_id: 'leader-fixed', role: 'leader' },
    policy: config.policy ?? {
      display_mode: 'split_pane',
      worker_launch_mode: config.worker_launch_mode ?? 'interactive',
      dispatch_mode: 'hook_preferred_with_fallback',
      dispatch_ack_timeout_ms: 15_000,
    },
    governance: config.governance ?? {
      delegation_only: false,
      plan_approval_required: false,
      nested_teams_allowed: false,
      one_team_per_leader_session: true,
      cleanup_requires_all_workers_inactive: true,
    },
    permissions_snapshot: { approval_mode: 'default', sandbox_mode: 'workspace-write', network_access: false },
    tmux_session: config.tmux_session,
    worker_count: config.worker_count,
    workers,
    next_task_id: config.next_task_id ?? 1,
    created_at: config.created_at,
    leader_cwd: config.leader_cwd,
    team_state_root: config.team_state_root,
    leader_pane_id: config.leader_pane_id ?? null,
    hud_pane_id: config.hud_pane_id ?? null,
    resize_hook_name: config.resize_hook_name ?? null,
    resize_hook_target: config.resize_hook_target ?? null,
  };
}

function persistFixtureAuthority(teamName: string, stateCwd: string): void {
  const configPath = absPath(stateCwd, TeamPaths.config(teamName));
  if (!existsSync(configPath)) return;
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>;
  const serverIdentity = fixtureTmuxServerIdentity(stateCwd);
  const manifestPath = absPath(stateCwd, TeamPaths.manifest(teamName));
  const existingManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>
    : {};
  config.instance_id = config.instance_id ?? TEAM_INSTANCE_ID;
  config.tmux_server_identity = serverIdentity;
  config.leader_pane_id = /^%\d+$/.test(String(config.leader_pane_id ?? ''))
    ? config.leader_pane_id
    : '%0';
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(manifestPath, JSON.stringify(fixtureManifest(config, serverIdentity, existingManifest)));
}

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
});

function mkdtempSync(prefix: string): string {
  const root = createTempDir(prefix);
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return root;
}

async function reservePersistedTeamInstance(teamName: string, cwd: string, instanceId = TEAM_INSTANCE_ID): Promise<void> {
  await reserveTeamInstance({ teamName, cwd, instanceId });
}

async function activatePersistedTeamInstance(teamName: string, cwd: string, instanceId = TEAM_INSTANCE_ID): Promise<void> {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  config.instance_id = instanceId;
  config.tmux_server_identity = fixtureTmuxServerIdentity();
  config.leader_pane_id = /^%\d+$/.test(String(config.leader_pane_id ?? ''))
    ? config.leader_pane_id
    : '%0';
  const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
  const existingManifest = existsSync(manifestPath)
    ? JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, any>
    : {};
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(manifestPath, JSON.stringify(fixtureManifest(
    config,
    config.tmux_server_identity as ReturnType<typeof fixtureTmuxServerIdentity>,
    existingManifest,
  )));
  const binding = createTeamInstanceBinding({ teamName, cwd, instanceId });
  await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
    await activateTeamInstanceUnderLock(binding);
  });
}

afterEach(() => {
  delete process.env.OMC_TEAM_KILL_PANE_TREE;
  vi.clearAllMocks();
  paneMocks.clearPaneLiveness();
  paneMocks.blockPane(undefined);
  if (cwd) removeWithPushGuards(cwd);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

async function expectRecoveryLockReleased(teamName: string, workerName: string, suffix: string): Promise<void> {
  // Probe first: the original recovery has already returned, so it must have released the lifecycle lock.
  // A zero-wait acquisition succeeds only when no owner holds the lock. Checking before the followup attributes
  // a leaked lock to the original recovery, not to the followup attempt.
  await expect(withTeamInstanceLifecycleLock(cwd, teamName, () => 'free', 0)).resolves.toBe('free');
  const requestId = `${suffix}-followup-request`;
  const followupRecoveryId = `${suffix}-followup-recovery`;
  reserveRecoveryRequest(cwd, requestId, {
    operation: 'recover-worker',
    workspaceHash: createHash('sha256').update(cwd).digest('hex'),
    teamName,
    workerName,
    instanceId: TEAM_INSTANCE_ID,
  }, followupRecoveryId);
  // No wall-clock race. The followup returns by itself: a free lock yields team_mutation_busy at whatever speed
  // the machine allows, while a lock that is really held exhausts its own 10 s budget and yields
  // runtime_owner_unavailable, which the outcome assertion rejects. The case timeout (vitest testTimeout 30 s)
  // covers the first attempt plus that worst-case lock wait.
  const followup = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName, requestId, instanceId: TEAM_INSTANCE_ID });
  expect(followup).toMatchObject({
    outcome: 'failed',
    committed: false,
    error: 'team_mutation_busy',
    recoveryId: followupRecoveryId,
  });
  const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
  expect(config.active_recovery?.recovery_id).not.toBe(followupRecoveryId);
}

async function attachPersistedPriorLaunch(teamName: string, configPath: string): Promise<void> {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const worker = config.workers[0];
  const provider = worker.launch_descriptor?.provider ?? worker.worker_cli;
  const attempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: worker.name, paneId: '%1',
    instanceId: TEAM_INSTANCE_ID, provider, runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'initial' } });
  const stopPath = join(cwd, `${teamName}-prior-provider-stop`);
  const providerScript = [
    "const fs=require('node:fs')",
    `const stopPath=${JSON.stringify(stopPath)}`,
    'const deadline=Date.now()+5000',
    'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
  ].join(';');
  const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
    attempt,
    [process.execPath, '-e', providerScript],
    cwd,
  ));
  let launchCompleted = false;
  try {
    await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toBe(true);
    writeFileSync(stopPath, 'stop');
    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    launchCompleted = true;
    worker.pane_id = '%1';
    worker.launch_attempt_id = attempt.attempt_id;
    writeFileSync(configPath, JSON.stringify(config));
  } finally {
    if (!launchCompleted) {
      writeFileSync(stopPath, 'stop');
      await bootstrap.catch(() => ({ outcome: 'provider_spawn_failed' as const }));
    }
  }
}

// Records a recovery writes before it splits a pane, one per pane attempt.
function paneSplitRecords(teamName: string, recoveryId: string): string[] {
  const dir = absPath(cwd, TeamPaths.recoveryPaneSplits(teamName, recoveryId));
  return existsSync(dir) ? readdirSync(dir) : [];
}

describe('recovery pane rollback evidence', () => {
  it('retains the attempt and publishes durable evidence when pane cleanup cannot be verified', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-orphan-'));
    const teamName = 'orphan-team';
    const requestId = 'orphan-request';
    const recoveryId = 'orphan-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const workerCwd = join(cwd, 'worker-worktree');
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: workerCwd }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();
    expect(paneMocks.spawnWorkerInPane).toHaveBeenCalled();
    expect(paneMocks.spawnOwnedWorkerInPane).toHaveBeenCalledWith(
      `${teamName}:0`,
      expect.objectContaining({ paneId: '%2' }),
      expect.objectContaining({ cwd: workerCwd, launchStateCwd: cwd }),
    );
    expect(paneMocks.applyMainVerticalLayout).toHaveBeenCalledWith(
      `${teamName}:0`,
      expect.objectContaining({ required: true, tmuxServerIdentity: fixtureTmuxServerIdentity() }),
    );
    expect(paneMocks.applyMainVerticalLayout.mock.invocationCallOrder[0])
      .toBeLessThan(paneMocks.spawnOwnedWorkerInPane.mock.invocationCallOrder[0]);
    expect(paneMocks.killTeamPane).not.toHaveBeenCalled();
    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles[0]!), 'utf8'));
    expect(evidence).toMatchObject({ schema_version: 1, team_name: teamName, worker_name: 'worker-1',
      request_id: requestId, recovery_id: recoveryId, pane_id: '%2', reason: 'spawn failed --api-key=<redacted> after pane creation:provider_cleanup_unverified', liveness: 'alive' });
    await expectRecoveryLockReleased(teamName, 'worker-1', 'cleanup-failure');
  });

  // With OMC_TEAM_KILL_PANE_TREE the rollback of a recovery pane reads the tree of the pane through the hook of the real retirement, which
  // runs it under the launch lock right before the provider is terminated: a read after that cannot find a descendant that left the
  // provider's process group.
  it.each([['without', false], ['with', true]])('preserves the recovery pane when provider containment cannot be verified, %s OMC_TEAM_KILL_PANE_TREE', async (_what, treeKill) => {
    if (treeKill) process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    cwd = mkdtempSync(join(tmpdir(), 'recovery-provider-unverified-'));
    const teamName = 'provider-unverified-team';
    const requestId = 'provider-unverified-request';
    const recoveryId = 'provider-unverified-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1 }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (_sessionName, ownership) => {
      const attempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: 'worker-1', paneId: ownership.paneId,
        instanceId: TEAM_INSTANCE_ID, provider: 'claude', runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'recovery',
          recovery_id: recoveryId, replacement_generation: 2, pane_attempt_id: 'test-pane-attempt' } });
      const expected = JSON.parse(readFileSync(attempt.expectedPath, 'utf8'));
      writeFileSync(attempt.ackPath, JSON.stringify({ ...expected, kind: 'worker_launch_ack', written_at: new Date().toISOString() }));
      await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 });
      let reads = 0;
      return Object.defineProperty({ ownership }, 'attempt', {
        enumerable: true,
        get: () => {
          if (reads++ === 0) throw new Error('activation record failed');
          return attempt;
        },
      });
    });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(paneMocks.killTeamPane).not.toHaveBeenCalled();
    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles.length).toBeGreaterThan(0);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles.at(-1)!), 'utf8'));
    expect(evidence).toMatchObject({
      recovery_id: recoveryId,
      pane_id: '%2',
      reason: 'activation record failed:provider_cleanup_unverified',
      liveness: 'alive',
    });
    if (treeKill) expect(paneMocks.capturePaneProcessTree).toHaveBeenCalledWith(fixtureTmuxServerIdentity(), '%2');
    else expect(paneMocks.capturePaneProcessTree).not.toHaveBeenCalled();
  });

  // The rollback of a recovery pane whose provider is live and whose launch is accepted runs its cleanup: with OMC_TEAM_KILL_PANE_TREE the tree of
  // the pane is read while the provider is still live (the hook of the real retirement), and signalled first in the cleanup, once the provider is
  // gone and before the pane is killed. The cleanup asks for the kill of the pane without looking at the liveness of the pane first, so a pane
  // that died with its provider is still asked for a kill, and its tree is signalled all the same.
  // A pane that has left the target of the team by then (and may have been repurposed) is not read: its tree is neither read nor signalled.
  it.each([
    ['with the switch, the pane alive when the provider is gone', true, false, false],
    ['with the switch, the pane dead when the provider is gone', true, true, false],
    ['without the switch', false, false, false],
    ['with the switch, the pane no longer a pane of the team', true, false, true],
  ])('signals the tree of a rolled back recovery pane first, before the kill of the pane, %s', async (_what, treeKill, paneDiesWithProvider, paneLeftTheTeam) => {
    if (treeKill) process.env.OMC_TEAM_KILL_PANE_TREE = '1';
    const verifyDefault = paneMocks.verifyTeamTargetOwnership.getMockImplementation()!;
    if (paneLeftTheTeam) {
      paneMocks.verifyTeamTargetOwnership.mockImplementation(async target => (
        target.paneId === '%2' ? { kind: 'foreign' } as unknown as Awaited<ReturnType<typeof verifyDefault>> : verifyDefault(target)
      ));
    }
    cwd = mkdtempSync(join(tmpdir(), 'recovery-rollback-tree-'));
    const teamName = 'rollback-tree-team';
    const requestId = 'rollback-tree-request';
    const recoveryId = 'rollback-tree-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1 }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');
    const events: string[] = [];
    const detached = { panePid: 4000, pids: [4001], startIdentities: new Map([[4001, 'start-4001']]) };
    const stopPath = join(cwd, `${teamName}-new-provider-stop`);
    const providerScript = [
      "const fs=require('node:fs')",
      `const stopPath=${JSON.stringify(stopPath)}`,
      'const deadline=Date.now()+20000',
      'const timer=setInterval(()=>{if(fs.existsSync(stopPath)||Date.now()>deadline){clearInterval(timer);process.exit(0)}},10)',
    ].join(';');
    let providerPid = 0;
    let bootstrap: Promise<unknown> = Promise.resolve();
    const providerState = (): string => (isProcessAlive(providerPid) ? 'live' : 'gone');
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (_sessionName, ownership) => {
      const attempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: 'worker-1', paneId: ownership.paneId,
        instanceId: TEAM_INSTANCE_ID, provider: 'claude', runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'recovery',
          recovery_id: recoveryId, replacement_generation: 2, pane_attempt_id: 'test-pane-attempt' } });
      bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(attempt, [process.execPath, '-e', providerScript], cwd));
      await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toBe(true);
      providerPid = JSON.parse(readFileSync(attempt.startedPath, 'utf8')).pid as number;
      let reads = 0;
      return Object.defineProperty({ ownership }, 'attempt', {
        enumerable: true,
        get: () => {
          if (reads++ === 0) throw new Error('activation record failed');
          return attempt;
        },
      });
    });
    const defaultKill = paneMocks.killOwnedWorkerPane.getMockImplementation()!;
    // The replaced pane (%1) is retired before the new pane (%2) is allocated, and its tree is not the subject here.
    paneMocks.capturePaneProcessTree.mockImplementation(async (_identity: unknown, paneId: string) => {
      if (paneId !== '%2') return null;
      events.push(`capture:${providerState()}`);
      return detached;
    });
    paneMocks.terminatePaneProcessTree.mockImplementation(async (captured: unknown) => {
      events.push(`terminate:${providerState()}${captured === detached ? '' : ':other'}`);
      if (paneDiesWithProvider) paneMocks.setPaneLiveness('%2', 'dead');
      return { outcome: 'exited', survivors: [] };
    });
    paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      events.push('kill-pane');
      paneMocks.setPaneLiveness(ownership.paneId, 'dead');
      return null;
    });
    try {
      await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

      // The kill of the pane comes twice: from the cleanup of the retirement and from the loop that confirms the pane is gone.
      const treeRead = treeKill && !paneLeftTheTeam;
      expect(events).toEqual(treeRead ? ['capture:live', 'terminate:gone', 'kill-pane', 'kill-pane'] : ['kill-pane', 'kill-pane']);
      if (treeRead) expect(paneMocks.capturePaneProcessTree).toHaveBeenCalledWith(fixtureTmuxServerIdentity(), '%2');
      else expect(paneMocks.capturePaneProcessTree).not.toHaveBeenCalledWith(fixtureTmuxServerIdentity(), '%2');
      expect(providerState()).toBe('gone');
      // The rollback ran to its end: nothing is retained as evidence of a pane that could not be cleaned.
      expect(existsSync(absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`))).toBe(false);
    } finally {
      writeFileSync(stopPath, 'stop');
      await bootstrap.catch(() => undefined);
      paneMocks.killOwnedWorkerPane.mockImplementation(defaultKill);
      paneMocks.verifyTeamTargetOwnership.mockImplementation(verifyDefault);
      paneMocks.capturePaneProcessTree.mockReset();
      paneMocks.terminatePaneProcessTree.mockReset();
    }
  });

  // The confirming loop of the rollback runs its kill of the pane twice while the pane stays alive; a descendant that survives the tree kill is
  // named once, by the warning the loop writes when it gives up.
  it('names the descendants that survive the confirming kills of a rolled back recovery pane', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-rollback-survivor-'));
    const teamName = 'rollback-survivor-team';
    const requestId = 'rollback-survivor-request';
    const recoveryId = 'rollback-survivor-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1 }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');
    const stopPath = join(cwd, `${teamName}-new-provider-stop`);
    const providerScript = [
      "const fs=require('node:fs')",
      `const stopPath=${JSON.stringify(stopPath)}`,
      'const deadline=Date.now()+20000',
      'const timer=setInterval(()=>{if(fs.existsSync(stopPath)||Date.now()>deadline){clearInterval(timer);process.exit(0)}},10)',
    ].join(';');
    let bootstrap: Promise<unknown> = Promise.resolve();
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (_sessionName, ownership) => {
      const attempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: 'worker-1', paneId: ownership.paneId,
        instanceId: TEAM_INSTANCE_ID, provider: 'claude', runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'recovery',
          recovery_id: recoveryId, replacement_generation: 2, pane_attempt_id: 'test-pane-attempt' } });
      bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(attempt, [process.execPath, '-e', providerScript], cwd));
      await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 1_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toBe(true);
      let reads = 0;
      return Object.defineProperty({ ownership }, 'attempt', {
        enumerable: true,
        get: () => {
          if (reads++ === 0) throw new Error('activation record failed');
          return attempt;
        },
      });
    });
    const defaultKill = paneMocks.killOwnedWorkerPane.getMockImplementation()!;
    const survivor = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let killsOfNewPane = 0;
    paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      if (ownership.paneId !== '%2') return null;
      killsOfNewPane += 1;
      // the kill of the retirement: the pane is gone with its provider
      if (killsOfNewPane === 1) {
        paneMocks.setPaneLiveness('%2', 'dead');
        return null;
      }
      // the confirming loop: the pane stays alive, and the tree kill leaves the descendant running
      paneMocks.setPaneLiveness('%2', 'alive');
      return { outcome: 'unverifiable', survivors: [survivor.pid!] };
    });
    try {
      await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

      expect(killsOfNewPane).toBeGreaterThanOrEqual(3);
      const lines = warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('may still be running'));
      expect(lines).toEqual([expect.stringContaining(`worker-1: these processes started in its pane may still be running: ${survivor.pid}.`)]);
      const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
      const evidenceFiles = readdirSync(evidenceRoot);
      expect(evidenceFiles.length).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles.at(-1)!), 'utf8'))).toMatchObject({ pane_id: '%2', liveness: 'alive' });
    } finally {
      warn.mockRestore();
      survivor.kill('SIGKILL');
      writeFileSync(stopPath, 'stop');
      await bootstrap.catch(() => undefined);
      paneMocks.killOwnedWorkerPane.mockImplementation(defaultKill);
    }
  });

  it('reconciles an accepted initial launch pointer before treating the worker as already running', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-initial-pointer-'));
    const teamName = 'initial-pointer-team';
    const requestId = 'initial-pointer-request';
    const recoveryId = 'initial-pointer-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    const launchAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
      paneId: '%9',
      provider: 'claude',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'initial' },
    });
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      launchAttempt,
      [process.execPath, '-e', 'setInterval(()=>{},1000)'],
      cwd,
    ));
    try {
      await awaitWorkerLaunchAcknowledgement(launchAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 });
      await expect(awaitWorkerLaunchProviderStarted(launchAttempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
      await expect(loadCurrentWorkerLaunchAttempt({
        cwd,
        teamName,
        workerName: 'worker-1',
        instanceId: TEAM_INSTANCE_ID,
        provider: 'claude',
      })).resolves.toMatchObject({ attempt_id: launchAttempt.attempt_id, pane_id: '%9', context: { kind: 'initial' } });
      paneMocks.setPaneLiveness('%9', 'alive');

      await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
        .resolves.toMatchObject({ outcome: 'already_running', committed: true, newPaneId: '%9' });
      const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
      expect(persisted.workers[0]).toMatchObject({
        pane_id: '%9',
        launch_attempt_id: launchAttempt.attempt_id,
        operational_state: 'active',
      });
      expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    } finally {
      await retireWorkerLaunchAttempt(launchAttempt, 'test_cleanup').catch(() => false);
      await terminateWorkerLaunchProvider(launchAttempt).catch(() => false);
      await bootstrap.catch(() => ({ outcome: 'provider_spawn_failed' as const }));
    }
  });

  it('cleans a dead provider with persisted launch authority and continues recovery', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-legacy-dead-pane-'));
    const teamName = 'legacy-dead-pane-team';
    const requestId = 'legacy-dead-pane-request';
    const recoveryId = 'legacy-dead-pane-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    const priorAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
      paneId: '%1',
      provider: 'claude',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'initial' },
    });
    const priorBootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      priorAttempt,
      [process.execPath, '-e', 'setTimeout(() => process.exit(0), 500)'],
      cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(priorAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(priorAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
      .resolves.toBe(true);
    await expect(priorBootstrap).resolves.toMatchObject({ outcome: 'ran' });
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{
        name: 'worker-1',
        index: 1,
        ...launchMetadata,
        launch_attempt_id: priorAttempt.attempt_id,
        pane_id: '%1',
        replacement_generation: 1,
        working_dir: cwd,
      }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    // Saga and provider retirement observe the persisted launch's dead pane.
    // Replacement pane (%2) is alive so spawn-failure cleanup publishes orphan evidence.
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();
    expect(paneMocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
    // Dead pre-upgrade pane: no ownership kill required
    expect(paneMocks.adoptWorkerPaneOwnership).not.toHaveBeenCalledWith(
      expect.objectContaining({ paneId: '%1' }),
    );
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.active_recovery).toMatchObject({ recovery_id: recoveryId, worker_name: 'worker-1' });
  });

  it('kills a live owned pane after proving provider launch authority before replacement', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-legacy-live-pane-'));
    const teamName = 'legacy-live-pane-team';
    const requestId = 'legacy-live-pane-request';
    const recoveryId = 'legacy-live-pane-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, pane_id: '%1', replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    // Saga getLiveness reports dead even though the pane shell is live.
    // Provider retirement then kills the live owned pane; replacement uses %2.
    let legacyKillCount = 0;
    paneMocks.setPaneLiveness('%1', 'alive');
    paneMocks.setPaneLiveness('%2', 'alive');
    paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      if (ownership.paneId === '%1') {
        legacyKillCount += 1;
        paneMocks.setPaneLiveness('%1', 'dead');
      }
      // Successful owned kill of the legacy pane — do not throw
      return null;
    });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    expect(paneMocks.adoptWorkerPaneOwnership).toHaveBeenCalledWith(expect.objectContaining({
      paneId: '%1',
      leaderPaneId: '%0',
      providerTarget: `${teamName}:0`,
    }));
    expect(paneMocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(legacyKillCount).toBe(1);
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();
  });

  it('fail-closes legacy recovery when pane liveness is unknown', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-legacy-unknown-liveness-'));
    const teamName = 'legacy-unknown-liveness-team';
    const requestId = 'legacy-unknown-liveness-request';
    const recoveryId = 'legacy-unknown-liveness-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, pane_id: '%1', replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    // A pane without launch authority is not executable recovery evidence.
    paneMocks.setPaneLiveness('%1', 'unknown');

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.workers[0].pane_id).toBe('%1');
    expect(persisted.active_recovery).toMatchObject({ recovery_id: recoveryId, worker_name: 'worker-1' });
  });

  it('does not adopt a foreign/alias pane without launch authority', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-legacy-foreign-pane-'));
    const teamName = 'legacy-foreign-pane-team';
    const requestId = 'legacy-foreign-pane-request';
    const recoveryId = 'legacy-foreign-pane-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, pane_id: '%1', replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId });
    expect(paneMocks.adoptWorkerPaneOwnership).not.toHaveBeenCalled();
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.workers[0].pane_id).toBe('%1');
  });

  it('fail-closes recovery when owned pane kill cannot prove death', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-legacy-kill-fail-'));
    const teamName = 'legacy-kill-fail-team';
    const requestId = 'legacy-kill-fail-request';
    const recoveryId = 'legacy-kill-fail-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    const priorAttempt = await prepareWorkerLaunchAttempt({
      cwd,
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
      paneId: '%1',
      provider: 'claude',
      runtimeCliPath: '/runtime-cli.cjs',
      context: { kind: 'initial' },
    });
    const priorBootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      priorAttempt,
      [process.execPath, '-e', 'setTimeout(() => process.exit(0), 500)'],
      cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(priorAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(priorAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
      .resolves.toBe(true);
    await expect(priorBootstrap).resolves.toMatchObject({ outcome: 'ran' });
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{
        name: 'worker-1',
        index: 1,
        ...launchMetadata,
        launch_attempt_id: priorAttempt.attempt_id,
        pane_id: '%1',
        replacement_generation: 1,
        working_dir: cwd,
      }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'alive');
    paneMocks.killOwnedWorkerPane.mockResolvedValue(null);

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'worker_cleanup_incomplete', recoveryId });
    expect(paneMocks.killOwnedWorkerPane).toHaveBeenCalled();
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.workers[0].pane_id).toBe('%1');
    expect(persisted.active_recovery).toMatchObject({ recovery_id: recoveryId });
  });

  it('terminates the dead-pane provider before allocating a replacement pane', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-old-provider-retirement-'));
    const teamName = 'old-provider-team';
    const requestId = 'old-provider-request';
    const recoveryId = 'old-provider-recovery';
    await reservePersistedTeamInstance(teamName, cwd);
    const oldAttempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: 'worker-1', paneId: '%1',
      instanceId: TEAM_INSTANCE_ID, provider: 'claude', runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'initial' } });
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      oldAttempt, [process.execPath, '-e', 'setTimeout(()=>process.exit(0),500)'], cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(oldAttempt, { timeoutMs: 2_000, pollIntervalMs: 5 }))
      .resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(oldAttempt, { timeoutMs: 10_000, pollIntervalMs: 5 }))
      .resolves.toBe(true);
    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    const oldPid = JSON.parse(readFileSync(oldAttempt.startedPath, 'utf8')).pid as number;
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, launch_attempt_id: oldAttempt.attempt_id,
        pane_id: '%1', replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%9',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.splitTeamWorkerPaneWithEvidence.mockImplementationOnce(async () => {
      expect(isProcessAlive(oldPid)).toBe(false);
      return { commandSucceeded: true, provider: 'tmux' as const, splitTarget: '%9', direction: 'right' as const,
        rawOutput: '', stderr: '', paneId: null, tmuxServerIdentity: fixtureTmuxServerIdentity() };
    });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', recoveryId });
    expect(isProcessAlive(oldPid)).toBe(false);
    expect(existsSync(`${oldAttempt.decisionPath}.retired`)).toBe(true);
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalledTimes(1);
  });

  it('completes an idle Gemini recovery without requiring fabricated progress evidence', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-idle-gemini-'));
    const teamName = 'idle-gemini-team';
    const requestId = 'idle-gemini-request';
    const recoveryId = 'idle-gemini-recovery';
    const inboxPath = absPath(cwd, TeamPaths.inbox(teamName, 'worker-1'));
    const providerObservedPath = join(cwd, 'provider-observed-inbox.txt');
    const providerStopPath = join(cwd, 'provider-stop');
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(inboxPath, '..'), { recursive: true });
    writeFileSync(inboxPath, 'STALE PRE-RECOVERY INBOX', 'utf8');
    const serviceDescriptor = {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'service-attempt',
      workspace_root: cwd,
      auto_merge_enabled: false,
      cadence_policy: 'disabled',
    };
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{
        name: 'worker-1',
        index: 1,
        worker_cli: 'gemini',
        launch_descriptor: {
          schema_version: 1,
          provider: 'gemini',
          model: null,
          binary: process.execPath,
          args: ['-e', [
            "const fs=require('node:fs')",
            `const stopPath=${JSON.stringify(providerStopPath)}`,
            `fs.writeFileSync(${JSON.stringify(providerObservedPath)},fs.readFileSync(${JSON.stringify(inboxPath)},'utf8'))`,
            'const deadline=Date.now()+10000',
            'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
          ].join(';')],
        },
        pane_id: '%1',
        replacement_generation: 1,
        working_dir: cwd,
      }],
      agent_type: 'gemini',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%0',
      service_descriptor: serviceDescriptor,
    }));
    writeFileSync(absPath(cwd, TeamPaths.manifest(teamName)), JSON.stringify({
      schema_version: 2,
      name: teamName,
      instance_id: TEAM_INSTANCE_ID,
      state_revision: 1,
      task: 'test',
      leader: { session_id: 'leader', worker_id: 'leader-fixed', role: 'leader' },
      policy: { display_mode: 'split_pane', worker_launch_mode: 'interactive', dispatch_mode: 'hook_preferred_with_fallback', dispatch_ack_timeout_ms: 15000 },
      governance: { delegation_only: false, plan_approval_required: false, nested_teams_allowed: false, one_team_per_leader_session: true, cleanup_requires_all_workers_inactive: true },
      permissions_snapshot: { approval_mode: 'default', sandbox_mode: 'workspace-write', network_access: false },
      tmux_session: `${teamName}:0`,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, role: 'gemini', assigned_tasks: [], worker_cli: 'gemini' }],
      next_task_id: 1,
      created_at: new Date().toISOString(),
      leader_pane_id: '%0',
      service_descriptor: serviceDescriptor,
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');

    let bootstrapResult: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
    let launchedPath = '';
    let expectedLaunchAttemptId = '';
    let launchAttemptForCleanup: Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>> | undefined;
    let splitRecordsDuringSpawn: string[] = [];
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      ownership: { paneId: string },
      config: {
        cwd: string;
        launchStateCwd: string;
        teamName: string;
        workerName: string;
        provider: 'gemini';
        launchBootstrapPath: string;
        launchBinary: string;
        launchArgs: string[];
        envVars: Record<string, string>;
        instanceId: string;
        launchContext?: { kind: 'recovery'; recovery_id: string; replacement_generation: number; pane_attempt_id: string };
      },
    ) => {
      const attempt = await prepareWorkerLaunchAttempt({
        cwd: config.launchStateCwd,
        teamName: config.teamName,
        workerName: config.workerName,
        instanceId: config.instanceId,
        paneId: ownership.paneId,
        provider: config.provider,
        runtimeCliPath: config.launchBootstrapPath,
        context: config.launchContext,
      });
      launchAttemptForCleanup = attempt;
      splitRecordsDuringSpawn = paneSplitRecords(teamName, recoveryId);
      const gateSpec = JSON.parse(config.envVars.OMC_RECOVERY_GATE_SPEC);
      launchedPath = `${gateSpec.runPath}.launched`;
      expectedLaunchAttemptId = attempt.attempt_id;
      expect(gateSpec).toMatchObject({
        recoveryId,
        workerName: 'worker-1',
        replacementGeneration: 2,
        paneAttemptId: config.launchContext?.pane_attempt_id,
      });
      expect(config.launchContext).toMatchObject({
        kind: 'recovery',
        recovery_id: recoveryId,
        replacement_generation: 2,
      });
      const launchEnv: Record<string, string> = {
        ...config.envVars,
        OMC_WORKER_LAUNCH_ATTEMPT_ID: attempt.attempt_id,
      };
      launchEnv.OMC_RECOVERY_GATE_SPEC = JSON.stringify({
        ...gateSpec,
        launchAttempt: attempt,
      });
      const transport = await materializeWorkerLaunchTransport({
        attempt,
        providerArgv: [config.launchBinary, ...config.launchArgs],
        cwd: config.cwd,
        providerEnv: launchEnv,
        releaseAfterSpawn: true,
        windowsDelivery: false,
      });
      const bootstrapSpec = await readAndConsumeWorkerLaunchDescriptor(transport.bootstrapDescriptorPath);
      bootstrapResult = runWorkerLaunchBootstrap(bootstrapSpec);
      const accepted = await awaitWorkerLaunchAcknowledgement(attempt, {
        timeoutMs: 2_000,
        pollIntervalMs: 5,
      });
      if (!accepted.ok) throw new Error(`launch acknowledgement failed: ${accepted.reason}`);
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 }))
        .resolves.toBe(true);
      return { ownership, provider: config.provider, attempt };
    });

    try {
      await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
        .resolves.toMatchObject({ outcome: 'recovered', committed: true, recoveryId });
      // The split was recorded before it ran and cleared once the worker row took the pane.
      expect(splitRecordsDuringSpawn).toHaveLength(1);
      expect(paneSplitRecords(teamName, recoveryId)).toEqual([]);
      expect(bootstrapResult).toBeDefined();
      expect(existsSync(launchedPath)).toBe(true);
      expect(JSON.parse(readFileSync(launchedPath, 'utf8'))).toMatchObject({
        recovery_id: recoveryId,
        worker_name: 'worker-1',
        replacement_generation: 2,
        launch_attempt_id: expectedLaunchAttemptId,
      });
      expect(readFileSync(providerObservedPath, 'utf8')).toContain('Recovery completed for this idle worker.');
      expect(readFileSync(providerObservedPath, 'utf8')).not.toContain('STALE PRE-RECOVERY INBOX');
      // A recovered worker without a task still gets the message protocol, and its prompt-mode poll names the answer.
      const observedInbox = readFileSync(providerObservedPath, 'utf8');
      expect(observedInbox.split('## Message Protocol')).toHaveLength(2);
      expect(observedInbox.split('If you do not know something you need to do the task right')).toHaveLength(2);
      expect(observedInbox).toContain('"include_delivered":false');
      const followupRequestId = 'idle-gemini-followup-request';
      const followupRecoveryId = 'idle-gemini-followup-recovery';
      reserveRecoveryRequest(cwd, followupRequestId, {
        operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'),
        teamName,
        workerName: 'worker-1',
        instanceId: TEAM_INSTANCE_ID,
      }, followupRecoveryId);
      let lockTimeout: NodeJS.Timeout | undefined;
      const followup = await Promise.race([
        executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId: followupRequestId, instanceId: TEAM_INSTANCE_ID }),
        new Promise<never>((_, reject) => {
          lockTimeout = setTimeout(() => reject(new Error('recovery lock remained')), 10_000);
        }),
      ]);
      if (lockTimeout) clearTimeout(lockTimeout);
      expect(followup).toMatchObject({ outcome: 'already_running', committed: true, recoveryId: followupRecoveryId });
    } finally {
      writeFileSync(providerStopPath, 'stop');
      if (bootstrapResult) {
        await bootstrapResult.catch(() => ({ outcome: 'provider_spawn_failed' as const }));
      }
      if (launchAttemptForCleanup) {
        await retireWorkerLaunchAttempt(launchAttemptForCleanup, 'test_cleanup').catch(() => false);
      }
    }
    await expect(bootstrapResult!).resolves.toEqual({ outcome: 'ran', exitCode: 0, signal: null });
  });

  it('publishes durable orphan evidence when split succeeds without a parseable pane id', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-unaddressable-'));
    const teamName = 'unaddressable-team';
    const requestId = 'unaddressable-request';
    const recoveryId = 'unaddressable-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({ commandSucceeded: true, provider: 'tmux',
      splitTarget: '%0', direction: 'right', rawOutput: 'not-a-pane\n', stderr: '', paneId: null,
      tmuxServerIdentity: fixtureTmuxServerIdentity() });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

    expect(paneMocks.spawnWorkerInPane).not.toHaveBeenCalled();
    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles[0]!), 'utf8'));
    expect(evidence).toMatchObject({ schema_version: 1, team_name: teamName, worker_name: 'worker-1',
      request_id: requestId, recovery_id: recoveryId, pane_id: null, reason: 'pane_identity_pane_id_missing',
      liveness: 'unknown', unaddressable: true,
      split: { commandSucceeded: true, provider: 'tmux', rawOutput: 'not-a-pane', paneId: null } });
    await expectRecoveryLockReleased(teamName, 'worker-1', 'unaddressable-split');
  });

  it('persists failed split stdout and stderr as durable recovery orphan evidence', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-split-failed-'));
    const teamName = 'split-failed-team';
    const requestId = 'split-failed-request';
    const recoveryId = 'split-failed-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({ commandSucceeded: false, provider: 'tmux',
      splitTarget: '%0', direction: 'right', rawOutput: '%orphan\n', stderr: 'transport interrupted', paneId: null,
      tmuxServerIdentity: fixtureTmuxServerIdentity() });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles[0]!), 'utf8'));
    expect(evidence).toMatchObject({ reason: 'pane_identity_split_failed', unaddressable: true,
      split: { commandSucceeded: false, provider: 'tmux', rawOutput: '%orphan', stderr: 'transport interrupted', paneId: null } });
  });

  it('records a valid recovery split that loses provider-target membership before activation', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-membership-loss-'));
    const teamName = 'membership-loss-team';
    const requestId = 'membership-loss-request';
    const recoveryId = 'membership-loss-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%9',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.blockPane('%10');
    paneMocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({ commandSucceeded: true, provider: 'tmux',
      splitTarget: '%9', direction: 'right', rawOutput: '%10\n', stderr: '', paneId: '%10',
      tmuxServerIdentity: fixtureTmuxServerIdentity() });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'worker_activation_failed', recoveryId });
    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(paneMocks.killTeamPane).not.toHaveBeenCalled();
    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles[0]!), 'utf8'));
    expect(evidence).toMatchObject({ reason: 'pane_membership_unverified', unaddressable: true,
      split: { provider: 'tmux', paneId: '%10' } });
  });

  async function seedLayoutCleanupFailure(teamName: string): Promise<void> {
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName, worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%leader',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    paneMocks.setPaneLiveness('%1', 'dead');
    // The split pane survives the kill, so layout cleanup cannot be verified.
    paneMocks.setPaneLiveness('%2', 'alive');
  }

  function writeRecoveryIntent(teamName: string, requestId: string, recoveryId: string, ageMs: number): void {
    const workspaceHash = createHash('sha256').update(cwd).digest('hex');
    const path = absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId));
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
      recovery_id: recoveryId, operation: 'recover-worker', workspace_hash: workspaceHash,
      payload_hash: canonicalRecoveryPayloadHash({ operation: 'recover-worker', workspaceHash, teamName,
        workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }),
      team_name: teamName, worker_name: 'worker-1', instance_id: TEAM_INSTANCE_ID,
      created_at: new Date(Date.now() - ageMs).toISOString() }));
  }

  it('keeps the recovery active past the deadline after layout cleanup left its split pane alive', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-layout-deadline-'));
    const teamName = 'layout-deadline-team';
    const requestId = 'layout-deadline-request';
    const recoveryId = 'layout-deadline-recovery';
    await seedLayoutCleanupFailure(teamName);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    writeRecoveryIntent(teamName, requestId, recoveryId, 0);
    const execute = () => executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
    paneMocks.applyMainVerticalLayout.mockRejectedValue(new Error('layout failed'));
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_cleanup_incomplete', recoveryId });

      // The retry after the owner deadline must not drop the live, untracked pane.
      writeRecoveryIntent(teamName, requestId, recoveryId, 301_000);
      await expect(execute()).resolves.not.toMatchObject({ error: 'recovery_request_timeout' });
    } finally {
      paneMocks.applyMainVerticalLayout.mockResolvedValue(undefined);
    }
    expect(readRecoveryOutcome(cwd, requestId)?.kind).not.toBe('final');
    const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
    expect(config.active_recovery).toMatchObject({ recovery_id: recoveryId });
  });

  async function seedSplitRecovery(teamName: string, requestId: string, recoveryId: string): Promise<() => Promise<unknown>> {
    await seedLayoutCleanupFailure(teamName);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    writeRecoveryIntent(teamName, requestId, recoveryId, 0);
    return () => executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
  }

  async function expectStillActivePastDeadline(teamName: string, requestId: string, recoveryId: string,
    execute: () => Promise<unknown>): Promise<void> {
    writeRecoveryIntent(teamName, requestId, recoveryId, 301_000);
    await expect(execute()).resolves.not.toMatchObject({ error: 'recovery_request_timeout' });
    expect(readRecoveryOutcome(cwd, requestId)?.kind).not.toBe('final');
    const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
    expect(config.active_recovery).toMatchObject({ recovery_id: recoveryId });
  }

  async function expectTimeoutPastDeadline(teamName: string, requestId: string, recoveryId: string,
    execute: () => Promise<unknown>): Promise<void> {
    writeRecoveryIntent(teamName, requestId, recoveryId, 301_000);
    await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
    const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
    expect(config.active_recovery).toBeUndefined();
  }

  function killPanesCleanly(): () => void {
    paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      paneMocks.setPaneLiveness(ownership.paneId, 'dead');
      return null;
    });
    return () => paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      await paneMocks.killTeamPane(ownership.paneId);
      return null;
    });
  }

  // chmod cannot deny writes on Windows or to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps the recovery active past the deadline when the evidence for an unproven split pane cannot be written', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-evidence-unwritable-'));
    const teamName = 'evidence-unwritable-team';
    const requestId = 'evidence-unwritable-request';
    const recoveryId = 'evidence-unwritable-recovery';
    const execute = await seedSplitRecovery(teamName, requestId, recoveryId);
    paneMocks.blockPane('%2');
    const evidenceDir = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    mkdirSync(evidenceDir, { recursive: true });
    chmodSync(evidenceDir, 0o555);
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', recoveryId });
      expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();
      expect(readdirSync(evidenceDir)).toEqual([]);

      await expectStillActivePastDeadline(teamName, requestId, recoveryId, execute);
    } finally {
      chmodSync(evidenceDir, 0o755);
    }
  });

  it('keeps the recovery active past the deadline when the owner fails right after the split', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-split-crash-'));
    const teamName = 'split-crash-team';
    const requestId = 'split-crash-request';
    const recoveryId = 'split-crash-recovery';
    const execute = await seedSplitRecovery(teamName, requestId, recoveryId);
    // The pane may exist, but nothing after the split ran to track it.
    paneMocks.splitTeamWorkerPaneWithEvidence.mockRejectedValueOnce(new Error('owner died after split'));

    await expect(execute()).resolves.toMatchObject({ outcome: 'failed', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();

    await expectStillActivePastDeadline(teamName, requestId, recoveryId, execute);
  });

  // chmod cannot deny writes on Windows or to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not split a recovery pane when the split cannot be recorded first', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-split-unrecordable-'));
    const teamName = 'split-unrecordable-team';
    const requestId = 'split-unrecordable-request';
    const recoveryId = 'split-unrecordable-recovery';
    const execute = await seedSplitRecovery(teamName, requestId, recoveryId);
    const splitsDir = join(absPath(cwd, TeamPaths.recoveryPaneSplits(teamName, recoveryId)), '..');
    mkdirSync(splitsDir, { recursive: true });
    chmodSync(splitsDir, 0o555);
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'runtime_owner_unavailable', recoveryId });
    } finally {
      chmodSync(splitsDir, 0o755);
    }
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(teamName)), 'utf8'));
    expect(config.active_recovery).toMatchObject({ recovery_id: recoveryId });
  });

  it('lets the deadline end a recovery once its failed split pane is killed', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-split-killed-'));
    const teamName = 'split-killed-team';
    const requestId = 'split-killed-request';
    const recoveryId = 'split-killed-recovery';
    const execute = await seedSplitRecovery(teamName, requestId, recoveryId);
    let splitRecordsDuringSpawn: string[] = [];
    let fixtureFailure: unknown;
    const stopPath = join(cwd, 'provider-stop');
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (_sessionName, ownership, config) => {
      splitRecordsDuringSpawn = paneSplitRecords(teamName, recoveryId);
      let attempt: Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>>;
      let bootstrap: ReturnType<typeof runWorkerLaunchBootstrap> | undefined;
      try {
        attempt = await prepareWorkerLaunchAttempt({ cwd, teamName, workerName: 'worker-1', paneId: ownership.paneId,
          instanceId: TEAM_INSTANCE_ID, provider: 'claude', runtimeCliPath: '/runtime-cli.cjs',
          context: (config as { launchContext: Parameters<typeof prepareWorkerLaunchAttempt>[0]['context'] }).launchContext });
        // The provider runs until the test has seen it start, so the started
        // check cannot lose a race with its exit.
        bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(attempt, [process.execPath, '-e', [
          "const fs=require('node:fs')",
          `const stopPath=${JSON.stringify(stopPath)}`,
          'const deadline=Date.now()+30000',
          'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
        ].join(';')], cwd));
        if (!(await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).ok
          || !await awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 }))
          throw new Error('fixture provider did not start');
        writeFileSync(stopPath, 'stop');
        const exit = await bootstrap;
        if (exit.outcome !== 'ran' || exit.exitCode !== 0 || exit.signal !== null)
          throw new Error(`fixture provider ended with ${JSON.stringify(exit)}`);
      } catch (error) {
        fixtureFailure = error;
        throw error;
      } finally {
        try { writeFileSync(stopPath, 'stop'); } finally { await bootstrap?.catch(() => undefined); }
      }
      let reads = 0;
      return Object.defineProperty({ ownership }, 'attempt', {
        enumerable: true,
        get: () => {
          if (reads++ === 0) throw new Error('startup failed');
          return attempt;
        },
      });
    });
    const restoreKill = killPanesCleanly();
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    } finally {
      restoreKill();
    }
    // A fixture failure inside the mock would also surface as spawn_failed.
    expect(fixtureFailure).toBeUndefined();
    expect(splitRecordsDuringSpawn).toHaveLength(1);
    expect(existsSync(absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`))).toBe(false);

    // Nothing of this split is left alive, so the deadline applies again.
    await expectTimeoutPastDeadline(teamName, requestId, recoveryId, execute);
  });

  it('lets the deadline end a recovery once the split pane a failed layout left is killed', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-layout-killed-'));
    const teamName = 'layout-killed-team';
    const requestId = 'layout-killed-request';
    const recoveryId = 'layout-killed-recovery';
    const execute = await seedSplitRecovery(teamName, requestId, recoveryId);
    paneMocks.applyMainVerticalLayout.mockRejectedValueOnce(new Error('layout failed'));
    const restoreKill = killPanesCleanly();
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    } finally {
      restoreKill();
    }
    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();

    await expectTimeoutPastDeadline(teamName, requestId, recoveryId, execute);
  });

  // A split pane an earlier attempt of this recovery recorded, and a decision record that cannot be read. The recovery must
  // end before it splits again; the recorded pane is the only thing it may touch.
  // `corrupt` writes a decision record that is not JSON. `system-error` makes the decision path a directory, so reading it fails with EISDIR.
  async function seedUnreadableDecisionWithEarlierSplit(
    teamName: string,
    requestId: string,
    recoveryId: string,
    decision: 'corrupt' | 'system-error' = 'corrupt',
  ): Promise<() => Promise<unknown>> {
    await seedLayoutCleanupFailure(teamName);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    writeRecoveryIntent(teamName, requestId, recoveryId, 0);
    await recordRecoveryPaneSplit({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }, recoveryId, 'earlier-attempt', '%2');
    const decisionPath = absPath(cwd, TeamPaths.recoveryConversation(teamName, recoveryId));
    mkdirSync(join(decisionPath, '..'), { recursive: true });
    if (decision === 'corrupt') writeFileSync(decisionPath, 'not json');
    else mkdirSync(decisionPath);
    return () => executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID, resumeConversation: true });
  }

  it('stops the pane an earlier attempt recorded and splits nothing when the decision record cannot be read', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-decision-unreadable-'));
    const teamName = 'decision-unreadable-team';
    const requestId = 'decision-unreadable-request';
    const recoveryId = 'decision-unreadable-recovery';
    const execute = await seedUnreadableDecisionWithEarlierSplit(teamName, requestId, recoveryId);
    const restoreKill = killPanesCleanly();
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'invalid_persisted_state', recoveryId });
    } finally {
      restoreKill();
    }
    expect(paneMocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneSplitRecords(teamName, recoveryId)).toEqual([]);
  });

  it('keeps the pane marker of an earlier attempt that cannot be proven stopped, and splits nothing', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-decision-survivor-'));
    const teamName = 'decision-survivor-team';
    const requestId = 'decision-survivor-request';
    const recoveryId = 'decision-survivor-recovery';
    const execute = await seedUnreadableDecisionWithEarlierSplit(teamName, requestId, recoveryId);
    // %2 stays alive: the kill fails and the pane is not proven dead.
    await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_cleanup_incomplete', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneSplitRecords(teamName, recoveryId)).toEqual(['earlier-attempt.json']);
  });

  it('retries, and stops no pane, when the decision record fails with a system error rather than holding corrupt content', async () => {
    cwd = realpathSync.native(createTempDir(join(tmpdir(), 'recovery-decision-system-error-')));
    const teamName = 'decision-system-error-team';
    const requestId = 'decision-system-error-request';
    const recoveryId = 'decision-system-error-recovery';
    const execute = await seedUnreadableDecisionWithEarlierSplit(teamName, requestId, recoveryId, 'system-error');
    const restoreKill = killPanesCleanly();
    try {
      await expect(execute()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_cleanup_incomplete', recoveryId });
    } finally {
      restoreKill();
    }
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneSplitRecords(teamName, recoveryId)).toEqual(['earlier-attempt.json']);
  });

  it('ends a recovery as team_mutation_busy when a sleep starts after its owner was chosen, before any pane is split', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-sleep-after-owner-'));
    const teamName = 'sleep-after-owner-team';
    const requestId = 'sleep-after-owner-request';
    const recoveryId = 'sleep-after-owner-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await seedLayoutCleanupFailure(teamName);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    // The pre-lock check reads the config with no sleep. The sleep is written just before the owner election reads it under the lock.
    lockHook.beforeNext = () => {
      const now = new Date().toISOString();
      const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      config.sleep = { phase: 'stopping', reason: 'user', owner: { pid: process.pid, process_started_at: 'fixture-process-start' }, requested_at: now, updated_at: now };
      writeFileSync(configPath, JSON.stringify(config));
    };
    const result = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
    expect(lockHook.beforeNext).toBeUndefined();
    expect(result).toMatchObject({ outcome: 'failed', error: 'team_mutation_busy', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('puts the persisted CLI home of a replacement worker into its recovery gate env', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-cli-home-'));
    const teamName = 'cli-home-recovery-team';
    const requestId = 'cli-home-recovery-request';
    const recoveryId = 'cli-home-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{
        name: 'worker-1', index: 1, role: 'code-reviewer', assigned_tasks: [], worker_cli: 'codex',
        launch_descriptor: { schema_version: 1, provider: 'codex', model: null, binary: '/bin/echo', args: [] },
        cli_home: { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' },
        pane_id: '%1', replacement_generation: 1, working_dir: cwd,
      }],
      agent_type: 'codex', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%9',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    // The gate spec carries the provider env. Capture it at the spawn, then stop the launch.
    let gateEnv: Record<string, string> | undefined;
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (_sessionName: string, _ownership: unknown, config: { envVars: Record<string, string> }) => {
      gateEnv = (JSON.parse(config.envVars.OMC_RECOVERY_GATE_SPEC) as { env: Record<string, string> }).env;
      throw new Error('launch stopped after the gate env was captured');
    });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', recoveryId });
    expect(gateEnv).toMatchObject({ CODEX_HOME: '/home/tester/.codex-2' });
  });

  it('rejects a persisted provider descriptor whose validated path has changed', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-stale-provider-path-'));
    const teamName = 'stale-provider-team';
    const requestId = 'stale-provider-request';
    const recoveryId = 'stale-provider-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata,
        launch_descriptor: { ...launchMetadata.launch_descriptor, binary: '/tmp/path-shadow/claude' },
        pane_id: '%1', replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%9',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'launch_descriptor_unresolvable', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
  });

  it('never launches or kills when recovery split aliases the leader pane', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-pane-leader-alias-'));
    const teamName = 'leader-alias-team';
    const requestId = 'leader-alias-request';
    const recoveryId = 'leader-alias-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1, working_dir: cwd }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%9',
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.splitTeamWorkerPaneWithEvidence.mockResolvedValueOnce({
      commandSucceeded: true,
      provider: 'tmux',
      splitTarget: '%9',
      direction: 'right',
      rawOutput: '%9\n',
      stderr: '',
      paneId: '%9',
      tmuxServerIdentity: fixtureTmuxServerIdentity(),
    });

    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });

    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalled();
    expect(paneMocks.killTeamPane).not.toHaveBeenCalled();
    const evidenceRoot = absPath(cwd, `.omc/state/team/${teamName}/recovery/rollback-failures/${recoveryId}`);
    const evidenceFiles = readdirSync(evidenceRoot);
    expect(evidenceFiles).toHaveLength(1);
    const evidence = JSON.parse(readFileSync(join(evidenceRoot, evidenceFiles[0]!), 'utf8'));
    expect(evidence).toMatchObject({ reason: 'pane_identity_leader_alias', pane_id: null, unaddressable: true });
  });

  it.skipIf(process.platform === 'win32')('records a previous-boot end for a reused provider pid before recovery classifies liveness', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-reboot-proof-'));
    const teamName = 'reboot-proof-team';
    const requestId = 'reboot-proof-request';
    const recoveryId = 'reboot-proof-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    const nowBoot = hostBootNow();
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, ...launchMetadata, replacement_generation: 1 }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%leader',
      host_boot: {
        ...nowBoot,
        boot_id: nowBoot.boot_id === null ? null : `${nowBoot.boot_id}-earlier`,
        boot_time: nowBoot.boot_time - 10_000,
      },
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, any>;
    const attemptId = config.workers[0].launch_attempt_id as string;
    const startedPath = absPath(cwd, TeamPaths.workerLaunchStarted(teamName, 'worker-1', attemptId));
    const started = JSON.parse(readFileSync(startedPath, 'utf8')) as Record<string, unknown>;
    const currentIdentity = await getProcessStartIdentity(process.pid);
    expect(currentIdentity).toBeTruthy();
    const reusedIdentity = String(BigInt(currentIdentity!) + 1n);
    writeFileSync(startedPath, JSON.stringify({
      ...started,
      pid: process.pid,
      process_start_identity: reusedIdentity,
      boot_id: '22222222-2222-4222-8222-222222222222',
      written_at: new Date((nowBoot.boot_time - 600) * 1000).toISOString(),
      process_group_id: 999_999,
    }));
    for (const suffix of ['.terminal', '.termination-complete']) {
      try { unlinkSync(`${startedPath}${suffix}`); } catch { /* absent */ }
    }
    reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');

    const result = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });

    expect(result).not.toMatchObject({ error: 'worker_liveness_unknown' });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).toHaveBeenCalled();
    const proof = JSON.parse(readFileSync(`${startedPath}.termination-complete`, 'utf8')) as Record<string, unknown>;
    expect(proof).toMatchObject({
      kind: 'worker_launch_termination_complete',
      cleanup_verified: true,
      pid: process.pid,
      reason: 'previous_boot',
    });
  });
});

describe('recovery pane split record ids', () => {
  // A pane attempt id restored from a persisted launch record is only checked
  // to be non-empty text, so it can climb out of the record directory.
  const teamName = 'split-id-team';
  const recoveryId = 'split-id-recovery';
  const owner = () => ({ teamName, cwd, workerName: 'worker-1', requestId: 'split-id-request', instanceId: TEAM_INSTANCE_ID });
  const escaped = () => absPath(cwd, `.omc/state/team/${teamName}/recovery/x.json`);

  it.each(['../../x', '..', 'a/b', ''])('never deletes a file outside the record directory for pane attempt id %j', async (paneAttemptId) => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-split-id-clear-'));
    mkdirSync(join(escaped(), '..'), { recursive: true });
    writeFileSync(escaped(), 'sentinel');

    await clearRecoveryPaneSplit(owner(), recoveryId, paneAttemptId);
    expect(readFileSync(escaped(), 'utf8')).toBe('sentinel');
  });

  it.each([
    ['pane attempt id', recoveryId, '../../x'],
    ['recovery id', '../escaped', 'attempt-1'],
  ])('refuses to record a split with an unsafe %s', async (_label, unsafeRecoveryId, paneAttemptId) => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-split-id-record-'));

    await expect(recordRecoveryPaneSplit(owner(), unsafeRecoveryId, paneAttemptId)).rejects.toThrow();
    expect(existsSync(absPath(cwd, `.omc/state/team/${teamName}/recovery`))).toBe(false);
  });
});

describe('recovery of a parked worker', () => {
  // A parked worker has no pane_id. Its parked record names the pane it was stopped in, and recovery checks that pane.

  function writeFixtureConfig(teamName: string, configPath: string, worker: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      workers: [{ name: 'worker-1', index: 1, replacement_generation: 1, working_dir: cwd, ...worker }],
      agent_type: 'claude',
      created_at: new Date().toISOString(),
      tmux_session: `${teamName}:0`,
      lifecycle_state: 'active',
      state_revision: 1,
      leader_pane_id: '%0',
      ...extra,
    }));
  }

  function parkedRecord(paneId: string): Record<string, unknown> {
    return { pane_id: paneId, reason: 'sleep', interrupted: false, parked_at: new Date().toISOString(), conversation: null };
  }

  function sleepState(phase: 'stopping' | 'waking'): Record<string, unknown> {
    const now = new Date().toISOString();
    return { phase, reason: 'user', owner: { pid: process.pid, process_started_at: 'fixture-process-start' }, requested_at: now, updated_at: now };
  }

  // Launches a provider on the pane and lets it exit, so the launch record shows a dead provider.
  async function runExitedPriorLaunch(teamName: string, paneId: string, provider: 'claude' | 'gemini'): Promise<Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>>> {
    const attempt = await prepareWorkerLaunchAttempt({
      cwd, teamName, workerName: 'worker-1', instanceId: TEAM_INSTANCE_ID, paneId, provider,
      runtimeCliPath: '/runtime-cli.cjs', context: { kind: 'initial' },
    });
    const bootstrap = runWorkerLaunchBootstrap(buildWorkerLaunchBootstrapSpec(
      attempt, [process.execPath, '-e', 'setTimeout(() => process.exit(0), 500)'], cwd,
    ));
    await expect(awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toEqual({ ok: true });
    await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 })).resolves.toBe(true);
    await expect(bootstrap).resolves.toMatchObject({ outcome: 'ran' });
    return attempt;
  }

  // Records the exited launch on the worker row; the pane fields are left as the test set them.
  function attachLaunchAttempt(configPath: string, attemptId: string): void {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.workers[0].launch_attempt_id = attemptId;
    writeFileSync(configPath, JSON.stringify(config));
  }

  // Retires the exited launch with its cleanup recorded, as a restart that closed it does. The launch then reads as dead through its
  // retirement. A retirement without the cleanup record reads as unknown.
  async function retireCurrentWorkerLaunch(attempt: Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>>): Promise<void> {
    await expect(retireAndCleanupCurrentWorkerLaunchAttempt(attempt, 'test_retired_before_recovery', async () => true)).resolves.toBe(true);
  }

  // A worker on pane %1 with no launch authority, under a sleep phase. A recovery that passes the sleep check stops at worker_liveness_unknown.
  async function recoverWhileSleeping(phase: 'stopping' | 'waking', name: string) {
    cwd = mkdtempSync(join(tmpdir(), `recovery-sleep-${name}-`));
    const teamName = `sleep-${name}-team`;
    const requestId = `sleep-${name}-request`;
    const recoveryId = `sleep-${name}-recovery`;
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    await reservePersistedTeamInstance(teamName, cwd);
    writeFixtureConfig(teamName, configPath, { ...launchMetadata, pane_id: '%1' }, { sleep: sleepState(phase) });
    await activatePersistedTeamInstance(teamName, cwd);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'unknown');
    const result = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
    return { configPath, recoveryId, result };
  }

  // Waits for a replacement's bootstrap to end, at most 5 s. Bounded on purpose: a provider that never ends must not run into the
  // test timeout in the cleanup, because that would replace the error the recovery itself raised.
  async function settleBootstrap(bootstrap: Promise<unknown> | undefined): Promise<void> {
    if (!bootstrap) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); });
    await Promise.race([bootstrap.catch(() => undefined), limit]);
    clearTimeout(timer);
  }

  // Recovers a worker parked on %1 while %1 is a live pane: its provider ended, but the number now belongs to another pane. The team's
  // leader is on `leaderPaneId`. The adoption mock refuses that pane as the leader's, the way adoptWorkerPaneOwnership does (leader_alias),
  // and accepts every other pane, so an adoption of %1 is visible to the assertions.
  async function recoverParkedWorkerOnReusedPane(name: string, leaderPaneId: string) {
    cwd = mkdtempSync(join(tmpdir(), `recovery-parked-reused-${name}-`));
    const teamName = `parked-reused-${name}-team`;
    const requestId = `parked-reused-${name}-request`;
    const recoveryId = `parked-reused-${name}-recovery`;
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const stopPath = join(cwd, `parked-reused-${name}-provider-stop`);
    const replacement: {
      bootstrap?: ReturnType<typeof runWorkerLaunchBootstrap>;
      attempt?: Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>>;
    } = {};
    await reservePersistedTeamInstance(teamName, cwd);
    writeFixtureConfig(teamName, configPath, {
      worker_cli: 'gemini',
      launch_descriptor: {
        schema_version: 1,
        provider: 'gemini',
        model: null,
        binary: process.execPath,
        args: ['-e', [
          "const fs=require('node:fs')",
          `const stopPath=${JSON.stringify(stopPath)}`,
          'const deadline=Date.now()+10000',
          'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
        ].join(';')],
      },
      parked: parkedRecord('%1'),
    }, {
      agent_type: 'gemini',
      leader_pane_id: leaderPaneId,
      service_descriptor: {
        schema_version: 1,
        service_generation: 1,
        service_attempt_id: 'service-attempt',
        workspace_root: cwd,
        auto_merge_enabled: false,
        cadence_policy: 'disabled',
      },
    });
    await activatePersistedTeamInstance(teamName, cwd);
    attachLaunchAttempt(configPath, (await runExitedPriorLaunch(teamName, '%1', 'gemini')).attempt_id);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    // The old provider is gone, but %1 is alive as another pane. Nothing may adopt or kill it.
    paneMocks.setPaneLiveness('%1', 'alive');
    paneMocks.setPaneLiveness('%2', 'alive');
    const defaultAdoption = paneMocks.adoptWorkerPaneOwnership.getMockImplementation();
    paneMocks.adoptWorkerPaneOwnership.mockImplementation(async (input: { provider: 'tmux' | 'cmux'; providerTarget: string; paneId: string }) =>
      (input.paneId === leaderPaneId
        ? { ok: false, reason: 'leader_alias' }
        : await defaultAdoption!(input)) as never);
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      ownership: { paneId: string },
      config: {
        cwd: string;
        launchStateCwd: string;
        teamName: string;
        workerName: string;
        provider: 'gemini';
        launchBootstrapPath: string;
        launchBinary: string;
        launchArgs: string[];
        envVars: Record<string, string>;
        instanceId: string;
        launchContext?: { kind: 'recovery'; recovery_id: string; replacement_generation: number; pane_attempt_id: string };
      },
    ) => {
      const attempt = await prepareWorkerLaunchAttempt({
        cwd: config.launchStateCwd,
        teamName: config.teamName,
        workerName: config.workerName,
        instanceId: config.instanceId,
        paneId: ownership.paneId,
        provider: config.provider,
        runtimeCliPath: config.launchBootstrapPath,
        context: config.launchContext,
      });
      replacement.attempt = attempt;
      const gateSpec = JSON.parse(config.envVars.OMC_RECOVERY_GATE_SPEC);
      const transport = await materializeWorkerLaunchTransport({
        attempt,
        providerArgv: [config.launchBinary, ...config.launchArgs],
        cwd: config.cwd,
        providerEnv: {
          ...config.envVars,
          OMC_WORKER_LAUNCH_ATTEMPT_ID: attempt.attempt_id,
          OMC_RECOVERY_GATE_SPEC: JSON.stringify({ ...gateSpec, launchAttempt: attempt }),
        },
        releaseAfterSpawn: true,
        windowsDelivery: false,
      });
      const bootstrapSpec = await readAndConsumeWorkerLaunchDescriptor(transport.bootstrapDescriptorPath);
      replacement.bootstrap = runWorkerLaunchBootstrap(bootstrapSpec);
      const accepted = await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 });
      if (!accepted.ok) throw new Error(`launch acknowledgement failed: ${accepted.reason}`);
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
      return { ownership, provider: config.provider, attempt };
    });

    let result: Awaited<ReturnType<typeof executeRecoverDeadWorkerV2Owner>>;
    try {
      result = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
    } finally {
      paneMocks.adoptWorkerPaneOwnership.mockImplementation(defaultAdoption!);
      writeFileSync(stopPath, 'stop');
      await settleBootstrap(replacement.bootstrap);
      if (replacement.attempt) await retireWorkerLaunchAttempt(replacement.attempt, 'test_cleanup').catch(() => false);
    }
    return { configPath, recoveryId, result };
  }

  it('recovers a stopped worker onto a new pane and never adopts or kills the parked pane id that is now the leader pane', async () => {
    const { configPath, recoveryId, result } = await recoverParkedWorkerOnReusedPane('leader', '%1');
    expect(result).toMatchObject({ outcome: 'recovered', committed: true, recoveryId, oldPaneId: '%1', newPaneId: '%2' });
    expect(paneMocks.adoptWorkerPaneOwnership).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killTeamPane).not.toHaveBeenCalledWith('%1');
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.workers[0]).toMatchObject({ pane_id: '%2' });
    expect(persisted.workers[0].parked).toBeUndefined();
    expect(persisted.active_recovery).toBeUndefined();
  });

  it('recovers a stopped worker onto a new pane when its parked pane number is a live pane that is neither the leader nor a worker', async () => {
    // The adoption mock accepts %1 here, so the rule that a stopped worker's parked pane is never adopted or killed is what keeps %1 alone.
    const { configPath, recoveryId, result } = await recoverParkedWorkerOnReusedPane('foreign', '%0');
    expect(result).toMatchObject({ outcome: 'recovered', committed: true, recoveryId, oldPaneId: '%1', newPaneId: '%2' });
    expect(paneMocks.adoptWorkerPaneOwnership).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killTeamPane).not.toHaveBeenCalledWith('%1');
    const persisted = JSON.parse(readFileSync(configPath, 'utf8'));
    expect(persisted.workers[0]).toMatchObject({ pane_id: '%2' });
    expect(persisted.workers[0].parked).toBeUndefined();
    expect(persisted.active_recovery).toBeUndefined();
  });

  it('recovers a stopped worker whose recovery record names an older pane, using the pane it was parked in', async () => {
    cwd = mkdtempSync(join(tmpdir(), 'recovery-parked-stale-original-'));
    const teamName = 'parked-stale-original-team';
    const requestId = 'parked-stale-original-request';
    const recoveryId = 'parked-stale-original-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const now = new Date().toISOString();
    await reservePersistedTeamInstance(teamName, cwd);
    writeFixtureConfig(teamName, configPath, { ...launchMetadata, parked: parkedRecord('%5') }, {
      active_recovery: {
        request_id: requestId,
        recovery_id: recoveryId,
        worker_name: 'worker-1',
        owner_epoch: 1,
        owner_nonce: 'stale-owner',
        phase: 'reserved',
        state_revision: 1,
        created_at: now,
        updated_at: now,
        original_pane_id: '%1',
      },
    });
    await activatePersistedTeamInstance(teamName, cwd);
    const priorAttempt = await runExitedPriorLaunch(teamName, '%5', 'claude');
    attachLaunchAttempt(configPath, priorAttempt.attempt_id);
    await retireCurrentWorkerLaunch(priorAttempt);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%5', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');
    // No current pointer names %5, so liveness has to come from the parked %5 receipt. The stale original %1 must not stand in for it:
    // with %1 in its place, liveness would find no current launch and stop at worker_liveness_unknown.
    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    expect(paneMocks.spawnOwnedWorkerInPane).toHaveBeenCalled();
    expect(paneMocks.adoptWorkerPaneOwnership).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%1' }));
    expect(paneMocks.killOwnedWorkerPane).not.toHaveBeenCalledWith(expect.objectContaining({ paneId: '%5' }));
    expect(JSON.parse(readFileSync(configPath, 'utf8')).active_recovery).toMatchObject({ recovery_id: recoveryId, worker_name: 'worker-1' });
  });

  it('writes the conversation decision of a recovery whose parked record names no conversation', async () => {
    cwd = realpathSync.native(createTempDir(join(tmpdir(), 'recovery-parked-no-conversation-')));
    const teamName = 'parked-no-conversation-team';
    const requestId = 'parked-no-conversation-request';
    const recoveryId = 'parked-no-conversation-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const now = new Date().toISOString();
    await reservePersistedTeamInstance(teamName, cwd);
    writeFixtureConfig(teamName, configPath, { ...launchMetadata, parked: parkedRecord('%5') }, {
      active_recovery: {
        request_id: requestId,
        recovery_id: recoveryId,
        worker_name: 'worker-1',
        owner_epoch: 1,
        owner_nonce: 'no-conversation-owner',
        phase: 'reserved',
        state_revision: 1,
        created_at: now,
        updated_at: now,
        original_pane_id: '%1',
      },
    });
    await activatePersistedTeamInstance(teamName, cwd);
    const priorAttempt = await runExitedPriorLaunch(teamName, '%5', 'claude');
    attachLaunchAttempt(configPath, priorAttempt.attempt_id);
    await retireCurrentWorkerLaunch(priorAttempt);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%5', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');
    // The parked record has no conversation, so the decision is written fresh, as for a worker that never had one.
    await expect(executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID, resumeConversation: true }))
      .resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', recoveryId });
    const decision = JSON.parse(readFileSync(absPath(cwd, TeamPaths.recoveryConversation(teamName, recoveryId)), 'utf8'));
    expect(decision).toMatchObject({ recovery_id: recoveryId, conversation: 'fresh' });
  });

  it('answers team_mutation_busy while the team is stopping and touches no pane', async () => {
    const { configPath, recoveryId, result } = await recoverWhileSleeping('stopping', 'stopping');
    // Before the sleep check existed, the recovery reached liveness and stopped there with worker_liveness_unknown.
    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'team_mutation_busy', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(paneMocks.spawnOwnedWorkerInPane).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8')).active_recovery).toBeUndefined();
  });

  it('lets a recovery reach liveness while the team is waking', async () => {
    const { configPath, recoveryId, result } = await recoverWhileSleeping('waking', 'waking');
    // A waking team is not blocked. This also passes on the old code, which has no sleep check; it pins that waking does not block.
    expect(result).toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId });
    expect(paneMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(configPath, 'utf8')).active_recovery).toMatchObject({ recovery_id: recoveryId, worker_name: 'worker-1' });
  });
});

describe('recovery onto a Codex folder trust dialog', () => {
  // Codex's folder dialog, as Codex 0.177 draws it. The startup wait stops at it and reports codex_workspace_untrusted; the
  // legacy "Do you trust the contents of this directory?" dialog is answered with its first choice instead, so it is not used here.
  const trustDialog = 'Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.\n› 1. Trust and continue\n  2. Quit\n';

  it('ends a worker with a pending task as worker_startup_not_ready, with one start and no active recovery', async () => {
    cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'recovery-codex-trust-')));
    const teamName = 'codex-trust-team';
    const requestId = 'codex-trust-request';
    const recoveryId = 'codex-trust-recovery';
    const configPath = absPath(cwd, TeamPaths.config(teamName));
    const stopPath = join(cwd, 'codex-trust-provider-stop');
    const replacement: {
      bootstrap?: ReturnType<typeof runWorkerLaunchBootstrap>;
      attempt?: Awaited<ReturnType<typeof prepareWorkerLaunchAttempt>>;
    } = {};
    const providerScript = [
      "const fs=require('node:fs')",
      `const stopPath=${JSON.stringify(stopPath)}`,
      'const deadline=Date.now()+10000',
      'const timer=setInterval(()=>{if(fs.existsSync(stopPath)){clearInterval(timer);process.exit(0)}if(Date.now()>deadline){clearInterval(timer);process.exit(2)}},10)',
    ].join(';');
    await reservePersistedTeamInstance(teamName, cwd);
    mkdirSync(join(configPath, '..'), { recursive: true });
    writeFileSync(configPath, JSON.stringify({
      name: teamName,
      worker_count: 1,
      next_task_id: 1,
      workers: [{
        name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], worker_cli: 'codex',
        launch_descriptor: { schema_version: 1, provider: 'codex', model: null, binary: process.execPath, args: ['-e', providerScript] },
        pane_id: '%1', replacement_generation: 1, working_dir: cwd,
      }],
      agent_type: 'codex', created_at: new Date().toISOString(), tmux_session: `${teamName}:0`,
      lifecycle_state: 'active', state_revision: 1, leader_pane_id: '%9',
      service_descriptor: {
        schema_version: 1,
        service_generation: 1,
        service_attempt_id: 'service-attempt',
        workspace_root: cwd,
        auto_merge_enabled: false,
        cadence_policy: 'disabled',
      },
    }));
    await activatePersistedTeamInstance(teamName, cwd);
    await attachPersistedPriorLaunch(teamName, configPath);
    await teamCreateTask(teamName, { subject: 'Trust dialog', description: 'Runs once the folder is trusted', status: 'pending', owner: 'worker-1' }, cwd);
    reserveRecoveryRequest(cwd, requestId, {
      operation: 'recover-worker',
      workspaceHash: createHash('sha256').update(cwd).digest('hex'),
      teamName,
      workerName: 'worker-1',
      instanceId: TEAM_INSTANCE_ID,
    }, recoveryId);
    paneMocks.setPaneLiveness('%1', 'dead');
    paneMocks.setPaneLiveness('%2', 'alive');

    // The replacement's pane shows Codex's folder trust dialog for every capture; the startup wait reads it there.
    const defaultTmuxExec = vi.mocked(tmuxExecAsync).getMockImplementation()!;
    const defaultValidatedBinary = vi.mocked(resolveValidatedBinaryPath).getMockImplementation()!;
    const defaultKill = paneMocks.killOwnedWorkerPane.getMockImplementation()!;
    vi.mocked(tmuxExecAsync).mockImplementation((async (args: string[]) =>
      args.includes('capture-pane') ? { stdout: trustDialog, stderr: '' } : defaultTmuxExec(args)) as never);
    vi.mocked(resolveValidatedBinaryPath).mockImplementation(((agentType: string) =>
      agentType === 'codex' ? process.execPath : defaultValidatedBinary(agentType as never)) as never);
    paneMocks.killOwnedWorkerPane.mockImplementation(async (ownership: { paneId: string }) => {
      paneMocks.setPaneLiveness(ownership.paneId, 'dead');
      return null;
    });
    paneMocks.spawnOwnedWorkerInPane.mockImplementationOnce(async (
      _sessionName: string,
      ownership: { paneId: string },
      config: {
        cwd: string;
        launchStateCwd: string;
        teamName: string;
        workerName: string;
        provider: 'codex';
        launchBootstrapPath: string;
        launchBinary: string;
        launchArgs: string[];
        envVars: Record<string, string>;
        instanceId: string;
        launchContext?: { kind: 'recovery'; recovery_id: string; replacement_generation: number; pane_attempt_id: string };
      },
    ) => {
      const attempt = await prepareWorkerLaunchAttempt({
        cwd: config.launchStateCwd,
        teamName: config.teamName,
        workerName: config.workerName,
        instanceId: config.instanceId,
        paneId: ownership.paneId,
        provider: config.provider,
        runtimeCliPath: config.launchBootstrapPath,
        context: config.launchContext,
      });
      replacement.attempt = attempt;
      const gateSpec = JSON.parse(config.envVars.OMC_RECOVERY_GATE_SPEC);
      const transport = await materializeWorkerLaunchTransport({
        attempt,
        providerArgv: [config.launchBinary, ...config.launchArgs],
        cwd: config.cwd,
        providerEnv: {
          ...config.envVars,
          OMC_WORKER_LAUNCH_ATTEMPT_ID: attempt.attempt_id,
          OMC_RECOVERY_GATE_SPEC: JSON.stringify({ ...gateSpec, launchAttempt: attempt }),
        },
        releaseAfterSpawn: true,
        windowsDelivery: false,
      });
      const bootstrapSpec = await readAndConsumeWorkerLaunchDescriptor(transport.bootstrapDescriptorPath);
      replacement.bootstrap = runWorkerLaunchBootstrap(bootstrapSpec);
      const accepted = await awaitWorkerLaunchAcknowledgement(attempt, { timeoutMs: 2_000, pollIntervalMs: 5 });
      if (!accepted.ok) throw new Error(`launch acknowledgement failed: ${accepted.reason}`);
      await expect(awaitWorkerLaunchProviderStarted(attempt, { timeoutMs: 10_000, pollIntervalMs: 5 })).resolves.toBe(true);
      return { ownership, provider: config.provider, attempt };
    });

    let result: Awaited<ReturnType<typeof executeRecoverDeadWorkerV2Owner>> | undefined;
    try {
      result = await executeRecoverDeadWorkerV2Owner({ teamName, cwd, workerName: 'worker-1', requestId, instanceId: TEAM_INSTANCE_ID });
    } finally {
      vi.mocked(tmuxExecAsync).mockImplementation(defaultTmuxExec);
      vi.mocked(resolveValidatedBinaryPath).mockImplementation(defaultValidatedBinary);
      paneMocks.killOwnedWorkerPane.mockImplementation(defaultKill);
      if (replacement.attempt) await retireAndCleanupCurrentWorkerLaunchAttempt(replacement.attempt, 'test_cleanup', async () => true).catch(() => false);
      writeFileSync(stopPath, 'stop');
      await replacement.bootstrap?.catch(() => undefined);
    }
    // One start: the trust dialog stops the worker's first start, and the failure is final rather than transient.
    expect(result).toMatchObject({
      outcome: 'failed',
      committed: false,
      error: 'worker_startup_not_ready',
      message: 'worker_startup_not_ready:codex_workspace_untrusted',
      recoveryId,
    });
    expect(paneMocks.spawnOwnedWorkerInPane).toHaveBeenCalledTimes(1);
    // The replacement pane that showed the dialog is closed, and the task stays with its owner.
    expect(paneMocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    expect(JSON.parse(readFileSync(absPath(cwd, TeamPaths.taskFile(teamName, '1')), 'utf8'))).toMatchObject({
      owner: 'worker-1',
      status: 'pending',
    });
    expect(JSON.parse(readFileSync(configPath, 'utf8')).active_recovery).toBeUndefined();
  });
});
