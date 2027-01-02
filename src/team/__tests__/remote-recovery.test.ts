import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

type ServerIdentity = { socket_path: string; server_pid: number; process_started_at: string };

const tmuxMocks = vi.hoisted(() => {
  const state = {
    identity: undefined as ServerIdentity | undefined,
    paneLiveness: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  };
  return {
    setServerIdentity: (value: ServerIdentity) => { state.identity = value; },
    setPaneLiveness: (paneId: string, value: 'alive' | 'dead' | 'unknown') => { state.paneLiveness.set(paneId, value); },
    clearPaneLiveness: () => { state.paneLiveness.clear(); },
    tmuxExecAsync: vi.fn(async (args: string[]) => ({
      stdout: args.includes('list-panes') ? '%0\n%1\n%2\n' : '',
      stderr: '',
    })),
    tmuxCmdAsync: vi.fn(async (args: string[]) => ({
      stdout: args.includes('#{pid}') ? `${process.pid}\n` : '0\n',
      stderr: '',
    })),
    getOwnedWorkerLiveness: vi.fn(async (ownership: { paneId: string }) => state.paneLiveness.get(ownership.paneId) ?? 'unknown'),
    getWorkerLiveness: vi.fn(async (paneId: string) => state.paneLiveness.get(paneId) ?? 'unknown'),
    captureOwnedTeamPane: vi.fn(async () => ''),
    workerPaneBelongsToOwnedProviderTarget: vi.fn(async () => true),
    observeTmuxServerIdentity: vi.fn(async () => 'matching' as const),
    verifyTeamTargetOwnership: vi.fn(async (target: { provider: 'tmux' | 'cmux'; providerTarget: string; paneId: string }) => ({
      kind: 'owned' as const,
      provider: target.provider,
      providerTarget: target.providerTarget,
      recipient: 'worker' as const,
      recipientRole: 'worker' as const,
      paneId: target.paneId,
    })),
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
        ...(state.identity ? { tmuxServerIdentity: state.identity } : {}),
      },
    })),
    splitTeamWorkerPaneWithEvidence: vi.fn(async () => ({
      commandSucceeded: true,
      provider: 'tmux' as const,
      splitTarget: '%0',
      direction: 'right' as const,
      rawOutput: '%2\n',
      stderr: '',
      paneId: '%2' as string | null,
      ...(state.identity ? { tmuxServerIdentity: state.identity } : {}),
    })),
    spawnOwnedWorkerInPane: vi.fn(),
    killOwnedWorkerPane: vi.fn(async () => null),
    applyMainVerticalLayout: vi.fn(async () => undefined),
    capturePaneProcessTree: vi.fn(async () => null),
    terminatePaneProcessTree: vi.fn(async () => ({ outcome: 'exited' as const, survivors: [] })),
    killTeamPane: vi.fn(async () => undefined),
  };
});
// The launch attempt the fixture's dead agent was prepared with; the provider of every other attempt is alive.
const launchFixture = vi.hoisted(() => ({ deadAttemptId: '' }));
vi.mock('../../cli/tmux-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../cli/tmux-utils.js')>()),
  tmuxExecAsync: tmuxMocks.tmuxExecAsync,
  tmuxCmdAsync: tmuxMocks.tmuxCmdAsync,
}));
vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  ...tmuxMocks,
}));
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../worker-launch-ack.js')>()),
  withWorkerLaunchAttemptFence: vi.fn(async (_attempt: unknown, fn: () => Promise<unknown>) => ({ ok: true as const, value: await fn() })),
  retireWorkerLaunchAttempt: vi.fn(async () => true),
  terminateWorkerLaunchProvider: vi.fn(async () => true),
  retireAndCleanupCurrentWorkerLaunchAttempt: vi.fn(async (_attempt: unknown, _reason: string, cleanup: () => Promise<boolean>) => cleanup()),
  loadCurrentWorkerLaunchAttempt: vi.fn(async () => null),
  observeWorkerLaunchProvider: vi.fn(async (attempt: { attempt_id: string }): Promise<'alive' | 'dead'> =>
    attempt.attempt_id === launchFixture.deadAttemptId ? 'dead' : 'alive'),
  isWorkerLaunchAttemptAccepted: vi.fn(async () => true),
  isWorkerLaunchAttemptCurrent: vi.fn(async () => true),
  isWorkerLaunchRetirementPending: vi.fn(async () => false),
}));
vi.mock('../../platform/process-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/process-utils.js')>();
  return {
    ...actual,
    // The provider the fake panel reports is this test process.
    isProcessIdentityLive: async (pid: number, identity: string) =>
      pid === process.pid && identity === 'linux:4242' ? 'live' : actual.isProcessIdentityLive(pid, identity),
  };
});
vi.mock('../remote-transfer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-transfer.js')>()),
  transfer: vi.fn(),
}));
vi.mock('../remote-branch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-branch.js')>()),
  fetchRemoteBranch: vi.fn(),
}));
// Without importOriginal: loading the real bridge here loads remote-launch.ts inside this mock, and its later import of the bridge then gets the real one.
vi.mock('../remote-bridge.js', () => ({ syncRemoteWorker: vi.fn() }));
vi.mock('../../lib/ssh-hosts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ssh-hosts.js')>()),
  loadSshHosts: vi.fn(),
}));

import { canonicalRecoveryPayloadHash, readRecoveryOutcome, reserveRecoveryRequest as persistRecoveryRequest } from '../recovery-request-store.js';
import { executeRecoverDeadWorkerV2Owner } from '../runtime-v2.js';
import { syncRemoteWorker } from '../remote-bridge.js';
import { fetchRemoteBranch } from '../remote-branch.js';
import { buildRemoteLaunchDescriptor, isRemoteLaunch, readRemoteSpec, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { readRemoteLink, writeRemoteLink, type RemoteLinkRecord } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { transfer } from '../remote-transfer.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { reserveTeamInstance } from '../team-instance.js';
import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import * as launchAck from '../worker-launch-ack.js';
import type { WorkerLaunchAttempt } from '../worker-launch-ack.js';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';

const TEAM = 'remote-team';
const WORKER = 'worker-1';
const HOST: SshHost = { name: 'build', host: 'build.example', scope: 'user' };
const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'remote-request';
const RECOVERY_ID = 'remote-recovery';
const HEAD = 'c'.repeat(40);
const WORKER_ID = remoteWorkerId(TEAM, WORKER, TEAM_INSTANCE_ID);
const TASK_IN_PROGRESS_CLAIM = 'claim-token';
const TASK_IN_PROGRESS = (attemptId: string): string => JSON.stringify({
  id: '1', subject: 'Build', description: 'Build it', created_at: new Date().toISOString(), status: 'in_progress', owner: WORKER, version: 1,
  claim: { owner: WORKER, token: TASK_IN_PROGRESS_CLAIM, leased_until: new Date(Date.now() + 3_600_000).toISOString(), launch_attempt_id: attemptId },
});

interface GateSpec {
  recoveryId: string;
  workerName: string;
  replacementGeneration: number;
  paneAttemptId: string;
  readyPath: string;
  activatePath: string;
  runPath: string;
}

/** What the fake panel saw when the leader created it. */
interface SpawnedPanel {
  paneId: string;
  attemptId: string;
  /** The expect_attempt_id in remote.json at the moment the panel was created. */
  expectAttemptId: string | null;
  runPath: string;
}

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousRuntimeCliPath: string | undefined;
let deadAttempt: WorkerLaunchAttempt;
let spawned: SpawnedPanel[] = [];
const timers: NodeJS.Timeout[] = [];
/** The link the fake host reports for the panel's launch attempt. Each test sets what the panel does. */
let panelScript: (attemptId: string, runPath: string) => Promise<void> = startedPanel;

beforeEach(async () => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousRuntimeCliPath = process.env.OMC_RUNTIME_CLI_PATH;
  spawned = [];
  vi.mocked(transfer).mockReset();
  vi.mocked(syncRemoteWorker).mockReset();
  vi.mocked(fetchRemoteBranch).mockReset();
  vi.mocked(loadSshHosts).mockReset();
  vi.mocked(loadSshHosts).mockReturnValue([HOST]);
  vi.mocked(syncRemoteWorker).mockResolvedValue(0);
  vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: HEAD });
  panelScript = startedPanel;
  // The panel-open counter is cleared per case: no case may count a panel opened by an earlier one.
  tmuxMocks.splitTeamWorkerPaneWithEvidence.mockClear();
  tmuxMocks.spawnOwnedWorkerInPane.mockReset();
  tmuxMocks.spawnOwnedWorkerInPane.mockImplementation(async (_session: string, ownership: { paneId: string }, config: { workerName: string; envVars?: Record<string, string> }) => {
    const gate = JSON.parse(config.envVars?.OMC_RECOVERY_GATE_SPEC ?? 'null') as GateSpec;
    const attempt = await vi.importActual<typeof launchAck>('../worker-launch-ack.js').then((actual) => actual.prepareWorkerLaunchAttempt({
      cwd,
      teamName: TEAM,
      workerName: config.workerName,
      instanceId: TEAM_INSTANCE_ID,
      paneId: ownership.paneId,
      provider: 'claude',
      runtimeCliPath: '/runtime-cli.cjs',
    }));
    const expectAttemptId = readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER)).expect_attempt_id ?? null;
    spawned.push({ paneId: ownership.paneId, attemptId: attempt.attempt_id, expectAttemptId, runPath: gate.runPath });
    tmuxMocks.setPaneLiveness(ownership.paneId, 'alive');
    // The gate publishes its ready and adoption records; the provider is reported launched once the leader publishes the run record.
    const record = {
      recovery_id: gate.recoveryId,
      worker_name: gate.workerName,
      replacement_generation: gate.replacementGeneration,
      pane_attempt_id: gate.paneAttemptId,
      launch_attempt_id: attempt.attempt_id,
      launch_nonce: attempt.nonce,
      written_at: new Date().toISOString(),
    };
    mkdirSync(dirname(gate.readyPath), { recursive: true });
    writeFileSync(gate.readyPath, JSON.stringify(record));
    writeFileSync(`${gate.readyPath}.adoption-ready`, JSON.stringify(record));
    const watcher = setInterval(() => {
      if (!existsSync(gate.runPath)) return;
      clearInterval(watcher);
      // Once the panel runs, the agent reports its task as worked on: the startup evidence the leader reads for a replace with a task.
      const statusPath = absPath(cwd, TeamPaths.workerStatus(TEAM, WORKER));
      mkdirSync(dirname(statusPath), { recursive: true });
      writeFileSync(statusPath, JSON.stringify({ state: 'working', current_task_id: '1', launch_attempt_id: attempt.attempt_id, updated_at: new Date().toISOString() }));
      writeFileSync(`${gate.runPath}.launched`, JSON.stringify({ ...record, provider_pid: process.pid, provider_start_identity: 'linux:4242' }));
    }, 5);
    timers.push(watcher);
    await panelScript(attempt.attempt_id, gate.runPath);
    return { ownership, provider: 'claude' as const, attempt };
  });
});

afterEach(() => {
  for (const timer of timers.splice(0)) {
    clearInterval(timer);
    clearTimeout(timer);
  }
  tmuxMocks.clearPaneLiveness();
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  cwd = '';
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousRuntimeCliPath === undefined) delete process.env.OMC_RUNTIME_CLI_PATH;
  else process.env.OMC_RUNTIME_CLI_PATH = previousRuntimeCliPath;
});

function linkOf(launchAttemptId: string, state: RemoteLinkRecord['state'], options: { lastError?: string | null; started?: boolean } = {}): RemoteLinkRecord {
  return {
    host: HOST.name,
    state,
    since: new Date().toISOString(),
    launch_attempt_id: launchAttemptId,
    fetched_head: null,
    last_error: options.lastError ?? null,
    ...(options.started === true ? { started: true as const } : {}),
  };
}

/** The panel of a started agent: the host reports the agent connected and started under the new launch attempt. */
async function startedPanel(attemptId: string): Promise<void> {
  await writeRemoteLink(TEAM, WORKER, cwd, linkOf(attemptId, 'connected', { started: true }));
}

/** The leader's team: one remote worker holding one task in progress on a dead agent. Returns the snapshot a refusal must leave as it is. */
async function setUpRemoteTeam(): Promise<Record<string, string>> {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-recovery-')));
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  useTestRuntimeCli();
  await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: TEAM_INSTANCE_ID });
  deadAttempt = await vi.importActual<typeof launchAck>('../worker-launch-ack.js').then((actual) => actual.prepareWorkerLaunchAttempt({
    cwd,
    teamName: TEAM,
    workerName: WORKER,
    instanceId: TEAM_INSTANCE_ID,
    paneId: '%1',
    provider: 'claude',
    runtimeCliPath: '/runtime-cli.cjs',
  }));
  launchFixture.deadAttemptId = deadAttempt.attempt_id;
  vi.mocked(launchAck.loadCurrentWorkerLaunchAttempt).mockImplementation(async () => deadAttempt);
  const processStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture tmux process identity unavailable');
  const identity = { socket_path: join(cwd, '.omc-fixture-tmux.sock'), server_pid: process.pid, process_started_at: processStartedAt };
  tmuxMocks.setServerIdentity(identity);
  tmuxMocks.setPaneLiveness('%1', 'dead');
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(dirname(configPath), { recursive: true });
  const worker = {
    name: WORKER,
    index: 1,
    worker_cli: 'claude',
    role: 'executor',
    pane_id: '%1',
    pane_attempt_id: 'pane-attempt-dead',
    launch_attempt_id: deadAttempt.attempt_id,
    operational_state: 'active',
    replacement_generation: 1,
    worktree_path: join(cwd, 'worktree'),
    worktree_branch: `omc-team/${TEAM}/${WORKER}`,
    remote: { host: HOST.name, workspace: '/srv/app', worker_id: WORKER_ID },
    launch_descriptor: buildRemoteLaunchDescriptor('claude', null, remoteSpecPath(cwd, TEAM, WORKER)),
  };
  const config = {
    name: TEAM,
    instance_id: TEAM_INSTANCE_ID,
    leader_cwd: cwd,
    leader_pane_id: '%0',
    worker_count: 1,
    agent_type: 'claude',
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    lifecycle_state: 'active',
    state_revision: 3,
    tmux_server_identity: identity,
    service_descriptor: {
      schema_version: 1,
      service_generation: 1,
      service_attempt_id: 'service-attempt-1',
      auto_merge_enabled: false,
      workspace_root: cwd,
      cadence_policy: 'disabled',
    },
    workers: [worker],
  };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(absPath(cwd, TeamPaths.manifest(TEAM)), JSON.stringify({ ...config, schema_version: 2, next_task_id: 2, leader: { session_id: `${TEAM}:0`, worker_id: 'leader-fixed', role: 'leader' } }));
  const taskPath = absPath(cwd, TeamPaths.taskFile(TEAM, '1'));
  mkdirSync(dirname(taskPath), { recursive: true });
  writeFileSync(taskPath, TASK_IN_PROGRESS(deadAttempt.attempt_id));
  // The open task needs a recovery checkpoint before the recovery may reserve it, as a worker stopped by the runtime would leave.
  await ensureRuntimeCheckpoints(TEAM, WORKER, cwd, 'worker_stopped');
  mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
  writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), remoteSpec());
  await writeRemoteLink(TEAM, WORKER, cwd, linkOf(deadAttempt.attempt_id, 'ended', { lastError: 'remote_agent_ended' }));
  persistRecoveryRequest(cwd, REQUEST_ID, {
    operation: 'recover-worker',
    workspaceHash: createHash('sha256').update(cwd).digest('hex'),
    teamName: TEAM,
    workerName: WORKER,
    instanceId: TEAM_INSTANCE_ID,
  }, RECOVERY_ID);
  return snapshot();
}

function remoteSpec(): RemoteLaunchSpec {
  return {
    host: HOST.name,
    host_id: 'host-1',
    // The workspace on the host: a path the leader does not have, so a fetch that used it would find no repository.
    repo: '/srv/app',
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: 'a'.repeat(40),
  };
}

function snapshot(): Record<string, string> {
  const files: Record<string, string> = {
    config: readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'),
  };
  const tasksDir = absPath(cwd, TeamPaths.tasks(TEAM));
  for (const name of readdirSync(tasksDir).sort()) {
    files[`tasks/${name}`] = readFileSync(join(tasksDir, name), 'utf8');
  }
  return files;
}

function modePath(): string {
  return absPath(cwd, TeamPaths.recoveryRemoteMode(TEAM, RECOVERY_ID));
}

function taskPath(): string {
  return absPath(cwd, TeamPaths.taskFile(TEAM, '1'));
}

function hostState(state: Record<string, unknown>): void {
  vi.mocked(transfer).mockResolvedValue({ event: 'state', ...state });
}

/** The worker_state requests the leader sent to the host, in order. */
function stateRequests(): unknown[] {
  return vi.mocked(transfer).mock.calls.filter(([, request]) => (request as { op?: string }).op === 'worker_state');
}

function recover(): ReturnType<typeof executeRecoverDeadWorkerV2Owner> {
  return executeRecoverDeadWorkerV2Owner({
    teamName: TEAM,
    cwd,
    workerName: WORKER,
    requestId: REQUEST_ID,
    instanceId: TEAM_INSTANCE_ID,
  });
}

describe('remote worker recovery chooses its way before any team state changes', () => {
  it('leaves the task files and the config as they were when the host does not answer', async () => {
    const before = await setUpRemoteTeam();
    vi.mocked(transfer).mockRejectedValue(new Error('ssh connection lost'));

    await expect(recover()).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_liveness_unknown',
      recoveryId: RECOVERY_ID,
    });
    expect(snapshot()).toEqual(before);
    expect(existsSync(modePath())).toBe(false);
    expect(syncRemoteWorker).not.toHaveBeenCalled();
    expect(tmuxMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('treats a host that refuses worker_state as an unknown liveness', async () => {
    const before = await setUpRemoteTeam();
    vi.mocked(transfer).mockResolvedValue({ event: 'error', code: 'peer_changed' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect(snapshot()).toEqual(before);
    expect(existsSync(modePath())).toBe(false);
    expect(tmuxMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('records a reattach of a live agent with the host attempt and the attempt the worker had', async () => {
    await setUpRemoteTeam();
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({
      mode: 'reattach',
      host_attempt_id: 'attempt-live',
      previous_attempt_id: deadAttempt.attempt_id,
    });
    expect(syncRemoteWorker).not.toHaveBeenCalled();
    // The panel that reattaches the live agent expects that agent's launch attempt.
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.expectAttemptId).toBe('attempt-live');
  });

  it('keeps a reattach choice for a retry of the same recovery and does not ask the host again', async () => {
    await setUpRemoteTeam();
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    const choice = readFileSync(modePath(), 'utf8');

    // The retry of the same request returns the result the first run saved. The final record the first run wrote is kept and is
    // read before the phases (persistRecoveryFinal and readRecoveryOutcome), so the host is not asked again and no panel starts.
    // The host reports the agent gone now, which the retry never reads.
    hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });

    expect(stateRequests()).toHaveLength(1);
    expect(spawned).toHaveLength(1);
    expect(readFileSync(modePath(), 'utf8')).toBe(choice);
    expect(syncRemoteWorker).not.toHaveBeenCalled();
  });

  it('syncs a dead agent until drained, fetches its head, and records a replace with the attempt the worker had', async () => {
    await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(syncRemoteWorker).toHaveBeenCalledWith(remoteSpecPath(cwd, TEAM, WORKER), {
      cwd,
      untilDrained: true,
      timeoutMs: 60_000,
    });
    expect(fetchRemoteBranch).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: WORKER_ID, fetchedHead: null, repo: cwd }),
      HEAD,
    );
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({
      mode: 'replace',
      host_attempt_id: 'attempt-dead',
      previous_attempt_id: deadAttempt.attempt_id,
    });
    // A replace expects no earlier agent: remote.json names no launch attempt for the new panel.
    expect(spawned[0]!.expectAttemptId).toBeNull();
  });

  it('recovers a dead agent whose fetch outlasts the deadline that was still open when the attempt started', async () => {
    await setUpRemoteTeam();
    // The intent's deadline falls two seconds after the intent is written, so the attempt starts before it; the fetch below
    // returns only after it has passed.
    writeRecoveryIntent(298_000);
    const deadlineAt = Date.now() + 2_000;
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });
    vi.mocked(fetchRemoteBranch).mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, Math.max(0, deadlineAt + 20 - Date.now())));
      return { fetched_head: HEAD };
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(fetchRemoteBranch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({
      mode: 'replace',
      host_attempt_id: 'attempt-dead',
      previous_attempt_id: deadAttempt.attempt_id,
    });
  });

  it('leaves the choice open and the team unchanged when the sync of a dead agent fails', async () => {
    const before = await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockRejectedValue(new Error('the host lost the sync'));

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect(fetchRemoteBranch).not.toHaveBeenCalled();
    expect(existsSync(modePath())).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(tmuxMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });

  it('keeps a remote launch when the OMC CLI path moves, and refuses the launch of another worker', async () => {
    await setUpRemoteTeam();
    const descriptor = buildRemoteLaunchDescriptor('claude', null, remoteSpecPath(cwd, TEAM, WORKER));
    const moved = { ...descriptor, args: ['/moved/omc/cli.cjs', ...descriptor.args.slice(1)] };

    expect(isRemoteLaunch(moved, TEAM, WORKER, cwd)).toBe(true);
    expect(isRemoteLaunch(descriptor, TEAM, 'worker-2', cwd)).toBe(false);
  });

  it('rebuilds the panel of a worker whose saved launch names an older OMC CLI, and saves the CLI of this leader', async () => {
    await setUpRemoteTeam();
    persistWorkerCliPath(join(cwd, 'older-omc', 'cli.cjs'));
    rmSync(join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json'));
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(spawned).toHaveLength(1);
    expect(workerLaunchOnDisk().args[0]).toBe(join(cwd, 'bridge', 'cli.cjs'));
  });
});

/** Names a runtime CLI in a bridge directory of this case, with an OMC CLI beside it, so no case needs a build of the bridge. */
function useTestRuntimeCli(): void {
  const bridge = join(cwd, 'bridge');
  mkdirSync(bridge, { recursive: true });
  writeFileSync(join(bridge, 'runtime-cli.cjs'), '');
  writeFileSync(join(bridge, 'cli.cjs'), '');
  process.env.OMC_RUNTIME_CLI_PATH = join(bridge, 'runtime-cli.cjs');
}

/** Sets the OMC CLI path of the worker's saved launch, as a launch made before the CLI moved leaves it. */
function persistWorkerCliPath(cliPath: string): void {
  const path = absPath(cwd, TeamPaths.config(TEAM));
  const config = JSON.parse(readFileSync(path, 'utf8')) as { workers: Array<{ launch_descriptor: { args: string[] } }> };
  const launch = config.workers[0]!.launch_descriptor;
  launch.args = [cliPath, ...launch.args.slice(1)];
  writeFileSync(path, JSON.stringify(config));
}

/** The launch descriptor of the worker as the config on disk holds it now. */
function workerLaunchOnDisk(): { args: string[] } {
  const config = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8')) as { workers: Array<{ launch_descriptor: { args: string[] } }> };
  return config.workers[0]!.launch_descriptor;
}

/** The team config as it is on disk now. */
function configOnDisk(): { active_recovery?: Record<string, unknown> } {
  return JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'));
}

/** Merges the patch into the team config on disk, as an earlier owner of the team left it. */
function patchConfig(patch: Record<string, unknown>): void {
  const path = absPath(cwd, TeamPaths.config(TEAM));
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...patch }));
}

/** An active recovery of the worker, in the shape an election reserves it, held by an earlier owner of the team. */
function activeRecovery(requestId: string, recoveryId: string): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    request_id: requestId,
    recovery_id: recoveryId,
    worker_name: WORKER,
    owner_epoch: 1,
    owner_nonce: 'earlier-owner',
    phase: 'reserved',
    state_revision: 3,
    created_at: now,
    updated_at: now,
  };
}

/** The persisted intent of the recovery, written the way its admission writes it, created the given time ago. */
function writeRecoveryIntent(ageMs: number): void {
  const workspaceHash = createHash('sha256').update(cwd).digest('hex');
  const payload = { operation: 'recover-worker' as const, workspaceHash, teamName: TEAM, workerName: WORKER, instanceId: TEAM_INSTANCE_ID };
  const path = absPath(cwd, TeamPaths.recoveryIntent(TEAM, RECOVERY_ID));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schema_version: 1,
    kind: 'recover-worker',
    request_id: REQUEST_ID,
    recovery_id: RECOVERY_ID,
    operation: payload.operation,
    workspace_hash: workspaceHash,
    payload_hash: canonicalRecoveryPayloadHash(payload),
    team_name: TEAM,
    worker_name: WORKER,
    instance_id: TEAM_INSTANCE_ID,
    created_at: new Date(Date.now() - ageMs).toISOString(),
  }));
}

/** The task files of a snapshot. */
function taskFiles(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(files).filter(([name]) => name.startsWith('tasks/')));
}

describe('remote worker recovery asks a host that does not know the worker only through the leader link', () => {
  it('leaves the liveness unknown while the leader holds the link, and reattaches the live agent on the same request', async () => {
    const before = await setUpRemoteTeam();
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId: RECOVERY_ID });
    expect(snapshot()).toEqual(before);
    expect(existsSync(modePath())).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(tmuxMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();

    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({
      mode: 'reattach',
      host_attempt_id: 'attempt-live',
      previous_attempt_id: deadAttempt.attempt_id,
    });
    expect(stateRequests()).toHaveLength(2);
  });

  it('replaces the worker without a sync when the host does not know it and the leader has no link', async () => {
    await setUpRemoteTeam();
    rmSync(join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json'));
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({
      mode: 'replace',
      host_attempt_id: null,
      previous_attempt_id: deadAttempt.attempt_id,
    });
    expect(syncRemoteWorker).not.toHaveBeenCalled();
    expect(spawned[0]!.expectAttemptId).toBeNull();
  });

  it('leaves the choice open when the host reports the worker missing only after the sync of a dead agent', async () => {
    const before = await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });
      return 0;
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId: RECOVERY_ID });
    expect(syncRemoteWorker).toHaveBeenCalledTimes(1);
    expect(fetchRemoteBranch).not.toHaveBeenCalled();
    expect(existsSync(modePath())).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(spawned).toHaveLength(0);
  });

  it('does not ask the host about a recovery that another recovery holds, and leaves that recovery and the tasks as they were', async () => {
    const before = await setUpRemoteTeam();
    patchConfig({ active_recovery: activeRecovery('other-request', 'other-recovery') });
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'team_mutation_busy', recoveryId: RECOVERY_ID });
    expect(transfer).not.toHaveBeenCalled();
    expect(configOnDisk().active_recovery).toMatchObject({ request_id: 'other-request', recovery_id: 'other-recovery' });
    expect(taskFiles(snapshot())).toEqual(taskFiles(before));
    expect(spawned).toHaveLength(0);
  });

  it('finishes a shutdown without asking the host and leaves no active recovery behind', async () => {
    await setUpRemoteTeam();
    patchConfig({ lifecycle_state: 'shutting_down' });
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'team_shutting_down', recoveryId: RECOVERY_ID });
    expect(transfer).not.toHaveBeenCalled();
    expect(configOnDisk().active_recovery).toBeUndefined();
    expect(spawned).toHaveLength(0);
  });

  it('finishes a shutdown of its own recovery without asking the host and releases the recovery', async () => {
    await setUpRemoteTeam();
    patchConfig({ active_recovery: activeRecovery(REQUEST_ID, RECOVERY_ID), lifecycle_state: 'shutting_down' });
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'team_shutting_down', recoveryId: RECOVERY_ID });
    expect(transfer).not.toHaveBeenCalled();
    expect(configOnDisk().active_recovery).toBeUndefined();
    expect(spawned).toHaveLength(0);
  });

  it('keeps its own recovery while the host does not know the worker, and releases it once the intent is past its deadline', async () => {
    await setUpRemoteTeam();
    patchConfig({ active_recovery: activeRecovery(REQUEST_ID, RECOVERY_ID) });
    writeRecoveryIntent(0);
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId: RECOVERY_ID });
    expect(configOnDisk().active_recovery).toMatchObject({ recovery_id: RECOVERY_ID });
    expect(stateRequests()).toHaveLength(1);
    expect(spawned).toHaveLength(0);

    writeRecoveryIntent(301_000);
    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout', recoveryId: RECOVERY_ID });
    expect(configOnDisk().active_recovery).toBeUndefined();
    expect(readRecoveryOutcome(cwd, REQUEST_ID)).toMatchObject({ kind: 'final' });
    expect(stateRequests()).toHaveLength(1);
    expect(spawned).toHaveLength(0);
  });

  it('records the timeout of a recovery with no active recovery, without asking the host', async () => {
    await setUpRemoteTeam();
    writeRecoveryIntent(301_000);
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout', recoveryId: RECOVERY_ID });
    expect(transfer).not.toHaveBeenCalled();
    expect(configOnDisk().active_recovery).toBeUndefined();
    expect(readRecoveryOutcome(cwd, REQUEST_ID)).toMatchObject({ kind: 'final' });
    expect(spawned).toHaveLength(0);
  });
});

describe('remote worker recovery keeps what the replaced link held', () => {
  const REFUSED = { path: 'verdicts/review.json', sha256: 'e'.repeat(64), reason: 'remote_merge_failed: the branch cannot move' };
  const REFUSED_TEXT = 'verdicts/review.json: remote_merge_failed: the branch cannot move';

  it('reports the reasons of the verdicts the replaced link held, in the result, the choice and a retry of the request', async () => {
    await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      await writeRemoteLink(TEAM, WORKER, cwd, { ...linkOf(deadAttempt.attempt_id, 'ended', { lastError: 'remote_agent_ended' }), rejected_verdicts: [REFUSED] });
      hostState({ alive: false, drained: true, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
      return 0;
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', unstored_verdicts: [REFUSED_TEXT] });
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toMatchObject({ mode: 'replace', unstored_verdicts: [REFUSED_TEXT] });
    // The new panel wrote a new link, which no longer holds the verdict.
    expect(await readRemoteLink(TEAM, WORKER, cwd)).not.toHaveProperty('rejected_verdicts');

    const requests = stateRequests().length;
    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, unstored_verdicts: [REFUSED_TEXT] });
    expect(stateRequests()).toHaveLength(requests);
    expect(spawned).toHaveLength(1);
  });

  it('saves the fetched head into the link as it is then, so a verdict stored during the fetch stays and is reported', async () => {
    await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });
    let linkAfterSave: RemoteLinkRecord | null = null;
    vi.mocked(fetchRemoteBranch).mockImplementation(async (spec) => {
      await writeRemoteLink(TEAM, WORKER, cwd, { ...linkOf(deadAttempt.attempt_id, 'ended', { lastError: 'remote_agent_ended' }), rejected_verdicts: [REFUSED] });
      await spec.saveFetchedHead(HEAD);
      linkAfterSave = await readRemoteLink(TEAM, WORKER, cwd);
      return { fetched_head: HEAD };
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, unstored_verdicts: [REFUSED_TEXT] });
    expect(linkAfterSave).toMatchObject({ fetched_head: HEAD, rejected_verdicts: [REFUSED] });
  });

  it('fails the drain without a new panel when the link record is gone before the fetched head is saved', async () => {
    const before = await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });
    vi.mocked(fetchRemoteBranch).mockImplementation(async (spec) => {
      rmSync(join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json'));
      await spec.saveFetchedHead(HEAD);
      return { fetched_head: HEAD };
    });

    await expect(recover()).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_liveness_unknown',
      message: expect.stringContaining('the leader has no link record of the worker'),
    });
    expect(existsSync(modePath())).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(spawned).toHaveLength(0);
  });

  it('reads a choice written before the unstored verdicts were kept, and recovers with it', async () => {
    await setUpRemoteTeam();
    mkdirSync(dirname(modePath()), { recursive: true });
    writeFileSync(modePath(), JSON.stringify({ mode: 'replace', host_attempt_id: 'attempt-dead', previous_attempt_id: deadAttempt.attempt_id }));

    const result = await recover();
    expect(result).toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(result).not.toHaveProperty('unstored_verdicts');
    expect(stateRequests()).toHaveLength(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.expectAttemptId).toBeNull();
  });

  it('leaves the liveness unknown when the host does not know the worker and its link record is corrupt', async () => {
    const before = await setUpRemoteTeam();
    writeFileSync(join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), 'remote-link.json'), '{"host": ');
    hostState({ alive: false, drained: true, missing: true, run: 0, head: '' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown', recoveryId: RECOVERY_ID });
    expect(snapshot()).toEqual(before);
    expect(existsSync(modePath())).toBe(false);
    expect(spawned).toHaveLength(0);
    expect(tmuxMocks.splitTeamWorkerPaneWithEvidence).not.toHaveBeenCalled();
  });
});
