import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
// The rebinding of the reattached claims can be interrupted once, after the config has been saved.
vi.mock('../team-ops.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-ops.js')>()),
  teamRebindRemoteClaims: vi.fn(async (...args: Parameters<typeof import('../team-ops.js').teamRebindRemoteClaims>) =>
    (await importOriginal<typeof import('../team-ops.js')>()).teamRebindRemoteClaims(...args)),
}));
vi.mock('../../platform/process-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/process-utils.js')>();
  return {
    ...actual,
    // The provider the fake panel reports is this test process.
    isProcessIdentityLive: async (pid: number, identity: string) =>
      pid === process.pid && identity === 'fixture-provider-start' ? 'live' : actual.isProcessIdentityLive(pid, identity),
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

import { reserveRecoveryRequest as persistRecoveryRequest } from '../recovery-request-store.js';
import { executeRecoverDeadWorkerV2Owner, REMOTE_START_LIMITS, validateRecoveryConversation } from '../runtime-v2.js';
import { syncRemoteWorker } from '../remote-bridge.js';
import { fetchRemoteBranch } from '../remote-branch.js';
import { buildRemoteLaunchDescriptor, readRemoteSpec, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { writeRemoteLink, type RemoteLinkRecord } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { transfer } from '../remote-transfer.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { reserveTeamInstance } from '../team-instance.js';
import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import { teamRebindRemoteClaims } from '../team-ops.js';
import * as launchAck from '../worker-launch-ack.js';
import type { WorkerLaunchAttempt } from '../worker-launch-ack.js';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';

const TEAM = 'remote-saga';
const WORKER = 'worker-1';
const HOST: SshHost = { name: 'build', host: 'build.example', scope: 'user' };
const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'remote-saga-request';
const RECOVERY_ID = 'remote-saga-recovery';
const HEAD = 'c'.repeat(40);
const WORKER_ID = remoteWorkerId(TEAM, WORKER, TEAM_INSTANCE_ID);
const CLAIM_TOKEN = 'claim-token';
const ORIGINAL_INBOX = 'ORIGINAL INBOX: the instruction the dead agent was given.\n';
const RESUME_SESSION_ID = 'remote-resume-session';

interface GateSpec {
  recoveryId: string;
  workerName: string;
  replacementGeneration: number;
  paneAttemptId: string;
  readyPath: string;
  activatePath: string;
  runPath: string;
  env: Record<string, string>;
}

/** What the fake panel saw when the leader created it. */
interface SpawnedPanel {
  paneId: string;
  attemptId: string;
  /** The expect_attempt_id in remote.json at the moment the panel was created. */
  expectAttemptId: string | null;
  runPath: string;
  /** The environment the panel starts with, as its gate carries it. */
  env: Record<string, string>;
}

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousRuntimeCliPath: string | undefined;
let deadAttempt: WorkerLaunchAttempt;
let spawned: SpawnedPanel[] = [];
const timers: NodeJS.Timeout[] = [];
/** What the fake host reports for the panel's launch attempt. Each scenario sets it. */
let panelScript: (attemptId: string, runPath: string) => Promise<void> = startedPanel;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousRuntimeCliPath = process.env.OMC_RUNTIME_CLI_PATH;
  spawned = [];
  panelScript = startedPanel;
  vi.mocked(transfer).mockReset();
  vi.mocked(syncRemoteWorker).mockReset();
  vi.mocked(fetchRemoteBranch).mockReset();
  vi.mocked(loadSshHosts).mockReset();
  vi.mocked(loadSshHosts).mockReturnValue([HOST]);
  vi.mocked(syncRemoteWorker).mockResolvedValue(0);
  vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: HEAD });
  vi.mocked(teamRebindRemoteClaims).mockClear();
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
    // The panel reads remote.json when it starts, so what the recovery wrote there before the pane exists is what it expects.
    const expectAttemptId = readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER)).expect_attempt_id ?? null;
    spawned.push({ paneId: ownership.paneId, attemptId: attempt.attempt_id, expectAttemptId, runPath: gate.runPath, env: gate.env });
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
      writeFileSync(`${gate.runPath}.launched`, JSON.stringify({ ...record, provider_pid: process.pid, provider_start_identity: 'fixture-provider-start' }));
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
  vi.unstubAllEnvs();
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

/** The host reports the panel's agent connected, then started, under the new launch attempt. */
async function startedPanel(attemptId: string): Promise<void> {
  await writeRemoteLink(TEAM, WORKER, cwd, linkOf(attemptId, 'connected', { started: true }));
}

/**
 * The host reports the agent connected, then ended with the given reason, never started. The end comes only after the leader
 * published the run record and the connected link had been visible for a while, so a connection alone is not taken as a start.
 */
function endedAfterConnectPanel(reason: string): (attemptId: string, runPath: string) => Promise<void> {
  return async (attemptId, runPath) => {
    await writeRemoteLink(TEAM, WORKER, cwd, linkOf(attemptId, 'connected'));
    const watcher = setInterval(() => {
      if (!existsSync(runPath)) return;
      clearInterval(watcher);
      timers.push(setTimeout(() => {
        void writeRemoteLink(TEAM, WORKER, cwd, linkOf(attemptId, 'ended', { lastError: reason }));
      }, 1_000));
    }, 5);
    timers.push(watcher);
  };
}

/** Names a runtime CLI in a bridge directory of this case, with an OMC CLI beside it, so no case needs a build of the bridge. */
function useTestRuntimeCli(): void {
  const bridge = join(cwd, 'bridge');
  mkdirSync(bridge, { recursive: true });
  writeFileSync(join(bridge, 'runtime-cli.cjs'), '');
  writeFileSync(join(bridge, 'cli.cjs'), '');
  process.env.OMC_RUNTIME_CLI_PATH = join(bridge, 'runtime-cli.cjs');
}

/**
 * The team of one remote worker on a dead agent. `task` says what the worker holds: a task in progress under the dead
 * launch attempt, or nothing. Returns the snapshot a refusal must leave as it is.
 */
async function setUpRemoteTeam(task: 'in_progress' | 'none'): Promise<Record<string, string>> {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-saga-')));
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
  // The dead agent's launch is the current one of the worker, so the recovery reads its pane as the worker's.
  launchFixture.deadAttemptId = deadAttempt.attempt_id;
  vi.mocked(launchAck.loadCurrentWorkerLaunchAttempt).mockImplementation(async () => deadAttempt);
  const processStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture tmux process identity unavailable');
  const identity = { socket_path: join(cwd, '.omc-fixture-tmux.sock'), server_pid: process.pid, process_started_at: processStartedAt };
  tmuxMocks.setServerIdentity(identity);
  tmuxMocks.setPaneLiveness('%1', 'dead');
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(dirname(configPath), { recursive: true });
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
    workers: [{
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
    }],
  };
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(absPath(cwd, TeamPaths.manifest(TEAM)), JSON.stringify({ ...config, schema_version: 2, next_task_id: 2, leader: { session_id: `${TEAM}:0`, worker_id: 'leader-fixed', role: 'leader' } }));
  const taskPath = absPath(cwd, TeamPaths.taskFile(TEAM, '1'));
  mkdirSync(dirname(taskPath), { recursive: true });
  writeFileSync(taskPath, task === 'in_progress'
    ? JSON.stringify({
      id: '1', subject: 'Build', description: 'Build it', created_at: new Date().toISOString(), status: 'in_progress', owner: WORKER, version: 1,
      claim: { owner: WORKER, token: CLAIM_TOKEN, leased_until: new Date(Date.now() + 3_600_000).toISOString(), launch_attempt_id: deadAttempt.attempt_id },
    })
    : JSON.stringify({ id: '1', subject: 'Build', description: 'Build it', created_at: new Date().toISOString(), status: 'completed', owner: WORKER, version: 2 }));
  // The open task needs a recovery checkpoint before the recovery may reserve it, as a worker stopped by the runtime would leave.
  if (task === 'in_progress') await ensureRuntimeCheckpoints(TEAM, WORKER, cwd, 'worker_stopped');
  const workerDir = absPath(cwd, TeamPaths.workerDir(TEAM, WORKER));
  mkdirSync(workerDir, { recursive: true });
  writeFileSync(join(workerDir, 'inbox.md'), ORIGINAL_INBOX);
  // The provider record of the dead agent names its launch attempt; a reattach moves it to the new one.
  writeFileSync(join(workerDir, 'provider-session.json'), JSON.stringify({ launch_attempt_id: deadAttempt.attempt_id, session_id: 'session-1' }));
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
    // The workspace on the host: a path the leader does not have.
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
  return {
    config: readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8'),
    task: readFileSync(taskPath(), 'utf8'),
  };
}

function taskPath(): string {
  return absPath(cwd, TeamPaths.taskFile(TEAM, '1'));
}

function workerFile(name: string): string {
  return join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), name);
}

/** The provider record of the dead agent, naming a Claude conversation the recovery can resume. The leader has no transcript of it. */
function writeResumableProviderSession(): void {
  writeFileSync(workerFile('provider-session.json'), JSON.stringify({
    schema_version: 1,
    provider: 'claude',
    session_id: RESUME_SESSION_ID,
    transcript_path: null,
    cwd,
    launch_attempt_id: deadAttempt.attempt_id,
    host_pid: null,
    source: 'hook',
    recorded_at: new Date().toISOString(),
  }));
}

function modePath(): string {
  return absPath(cwd, TeamPaths.recoveryRemoteMode(TEAM, RECOVERY_ID));
}

function hostState(state: Record<string, unknown>): void {
  vi.mocked(transfer).mockResolvedValue({ event: 'state', ...state });
}

function recover(options: { resumeConversation?: boolean } = {}): ReturnType<typeof executeRecoverDeadWorkerV2Owner> {
  return executeRecoverDeadWorkerV2Owner({
    teamName: TEAM,
    cwd,
    workerName: WORKER,
    requestId: REQUEST_ID,
    instanceId: TEAM_INSTANCE_ID,
    ...(options.resumeConversation === true ? { resumeConversation: true } : {}),
  });
}

function readTask(): { status: string; owner?: string; claim?: { launch_attempt_id?: string; token: string } } {
  return JSON.parse(readFileSync(taskPath(), 'utf8')) as { status: string; owner?: string; claim?: { launch_attempt_id?: string; token: string } };
}

describe('remote worker recovery, from the choice to the start of the new panel', () => {
  it('reattaches a live agent with an open task: the run record is published, the task follows the new attempt, the inbox stays', async () => {
    await setUpRemoteTeam('in_progress');
    vi.stubEnv('OMC_HOME', join(cwd, 'omc-home'));
    vi.stubEnv('XDG_CONFIG_HOME', join(cwd, 'xdg-config'));
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });

    expect(spawned).toHaveLength(1);
    const panel = spawned[0]!;
    // remote.json named the live agent before the panel existed.
    expect(panel.expectAttemptId).toBe('attempt-live');
    // The panel starts under the leader's config roots, so it reads the same ssh-hosts.json.
    expect(panel.env).toMatchObject({ OMC_HOME: join(cwd, 'omc-home'), XDG_CONFIG_HOME: join(cwd, 'xdg-config') });
    // The leader published the gate's run record under the new launch attempt.
    expect(JSON.parse(readFileSync(panel.runPath, 'utf8'))).toMatchObject({ launch_attempt_id: panel.attemptId, worker_name: WORKER });
    // The open task stays with the worker. A reattach adopts nothing: the rebinding in writeRun moves the claim to this attempt and keeps its token.
    expect(readTask()).toMatchObject({ status: 'in_progress', owner: WORKER, claim: { launch_attempt_id: panel.attemptId } });
    expect(readTask().claim?.token).toBe(CLAIM_TOKEN);
    // The provider record follows the attempt too.
    expect(JSON.parse(readFileSync(workerFile('provider-session.json'), 'utf8'))).toEqual({ launch_attempt_id: panel.attemptId, session_id: 'session-1' });
    // A reattached agent gets no new instruction.
    expect(readFileSync(workerFile('inbox.md'), 'utf8')).toBe(ORIGINAL_INBOX);
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'reattach', host_attempt_id: 'attempt-live', previous_attempt_id: deadAttempt.attempt_id });
  });

  it('fails a reattach whose link connects and then ends before the host reports the agent started', async () => {
    await setUpRemoteTeam('in_progress');
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    panelScript = endedAfterConnectPanel('agent_gone');

    await expect(recover()).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_startup_not_ready',
      message: 'worker_startup_not_ready:agent_gone',
      recoveryId: RECOVERY_ID,
    });
    expect(spawned).toHaveLength(1);
    // The panel that never started is stopped.
    expect(tmuxMocks.killOwnedWorkerPane).toHaveBeenCalledWith(expect.objectContaining({ paneId: '%2' }));
    // The open task stays in progress with the worker. The rebinding moved the claim to this panel's attempt before the run record was published, and kept its token.
    expect(readTask()).toMatchObject({ status: 'in_progress', owner: WORKER, claim: { launch_attempt_id: spawned[0]!.attemptId } });
    expect(readTask().claim?.token).toBe(CLAIM_TOKEN);
  });

  it('replaces a dead agent that had no work: the replacement succeeds once the host reports it started, with no evidence to wait for', async () => {
    await setUpRemoteTeam('none');
    hostState({ alive: false, drained: true, run: 0, head: '', launch_attempt_id: 'attempt-dead' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(spawned).toHaveLength(1);
    // A replace expects no earlier agent.
    expect(spawned[0]!.expectAttemptId).toBeNull();
    expect(readTask()).toMatchObject({ status: 'completed' });
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'replace', host_attempt_id: 'attempt-dead', previous_attempt_id: deadAttempt.attempt_id });
  });

  it('does not succeed a replace with a task when the host ends the new agent before it started', async () => {
    await setUpRemoteTeam('in_progress');
    hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    panelScript = endedAfterConnectPanel('agent_gone');

    await expect(recover()).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_startup_not_ready',
      message: 'worker_startup_not_ready:agent_gone',
      recoveryId: RECOVERY_ID,
    });
    expect(spawned).toHaveLength(1);
    // The open task stays in progress with the worker. A replace adopts it before the start, under a new claim token; a failed start does not requeue it.
    expect(readTask()).toMatchObject({ status: 'in_progress', owner: WORKER, claim: { launch_attempt_id: spawned[0]!.attemptId } });
    expect(readTask().claim?.token).not.toBe(CLAIM_TOKEN);
    // The inbox holds the continuation that adoption composed before the start, not the instruction of the dead agent.
    expect(readFileSync(workerFile('inbox.md'), 'utf8')).not.toBe(ORIGINAL_INBOX);
  });

  it('rebinds the reattached claims after an interruption that followed the config save, and keeps the attempt the worker had', async () => {
    await setUpRemoteTeam('in_progress');
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    // The interruption: the config naming the new launch attempt is saved, then the rebinding fails once.
    vi.mocked(teamRebindRemoteClaims).mockImplementationOnce(async () => {
      throw new Error('interrupted before the rebinding');
    });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', committed: false, recoveryId: RECOVERY_ID });
    const firstAttempt = spawned[0]!.attemptId;
    const saved = JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8')) as { workers: Array<{ launch_attempt_id?: string }> };
    expect(saved.workers[0]!.launch_attempt_id).toBe(firstAttempt);
    // A reattach adopts nothing, so the open claim still names the dead attempt and keeps its token: the rebinding did not run.
    // The provider record still names the dead attempt for the same reason.
    expect(readTask().claim?.launch_attempt_id).toBe(deadAttempt.attempt_id);
    expect(readTask().claim?.token).toBe(CLAIM_TOKEN);
    expect(JSON.parse(readFileSync(workerFile('provider-session.json'), 'utf8'))).toEqual({ launch_attempt_id: deadAttempt.attempt_id, session_id: 'session-1' });

    // The retry adopts the panel the first run started instead of starting another one. Its rebinding moves the provider record
    // from the attempt the worker had before the reattach, which the choice kept.
    await expect(recover()).resolves.toMatchObject({ outcome: 'recovered', committed: true, activation: 'active', servicesSync: 'synced', recoveryId: RECOVERY_ID });
    expect(spawned).toHaveLength(1);
    expect(teamRebindRemoteClaims).toHaveBeenLastCalledWith(TEAM, WORKER, firstAttempt, cwd, deadAttempt.attempt_id);
    expect(JSON.parse(readFileSync(workerFile('provider-session.json'), 'utf8'))).toEqual({ launch_attempt_id: firstAttempt, session_id: 'session-1' });
    expect(readTask()).toMatchObject({ status: 'in_progress', owner: WORKER, claim: { launch_attempt_id: firstAttempt } });
    expect(readTask().claim?.token).toBe(CLAIM_TOKEN);
  });

  it('prints the reason a refused rebinding gives, before the recovery fails', async () => {
    await setUpRemoteTeam('in_progress');
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    vi.mocked(teamRebindRemoteClaims).mockImplementationOnce(async () => {
      throw new Error('the task claim lock is held by another leader');
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(recover()).resolves.toMatchObject({ outcome: 'failed', committed: false, recoveryId: RECOVERY_ID });
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(written).toContain('[team/runtime-v2] the task claim lock is held by another leader\n');
    } finally {
      stderr.mockRestore();
    }
  });

  it('ends a replace whose resumed Claude conversation did not open with conversation_resume_failed', async () => {
    await setUpRemoteTeam('none');
    hostState({ alive: false, drained: true, run: 0, head: '', launch_attempt_id: 'attempt-dead' });
    // The provider record of the dead agent names the conversation it ran, so the recovery asks to resume it.
    writeResumableProviderSession();
    // The host's agent stops at the resume prompt: it connects, then ends with that reason, and never reports started.
    panelScript = endedAfterConnectPanel('claude_resume_choice_pending');

    await expect(recover({ resumeConversation: true })).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_startup_not_ready',
      message: 'worker_startup_not_ready:conversation_resume_failed',
      recoveryId: RECOVERY_ID,
    });
    expect(spawned).toHaveLength(1);
    // The conversation was decided as resumed, with no transcript on the leader, and the panel was told to reopen it.
    expect(JSON.parse(readFileSync(absPath(cwd, TeamPaths.recoveryConversation(TEAM, RECOVERY_ID)), 'utf8'))).toMatchObject({
      conversation: 'resumed',
      session_id: RESUME_SESSION_ID,
      transcript_path: null,
    });
    expect(readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER))).toMatchObject({ resume_session_id: RESUME_SESSION_ID });
  });

  it('ends a replace with an open task whose resumed conversation reports started but shows no work, as a resume that did not open', async () => {
    await setUpRemoteTeam('in_progress');
    hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    writeResumableProviderSession();
    // The default panel connects and reports the agent started, and no task or status change follows. The evidence wait is the
    // production budget of a Claude pane with no work (1.25 s, then 30 s), which the test does not shorten: the timeout covers it.
    await expect(recover({ resumeConversation: true })).resolves.toMatchObject({
      outcome: 'failed',
      error: 'worker_startup_not_ready',
      message: 'worker_startup_not_ready:conversation_resume_failed',
      recoveryId: RECOVERY_ID,
    });
    // The failure is final for the resumed conversation: no second panel is started.
    expect(spawned).toHaveLength(1);
    expect(readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER))).toMatchObject({ resume_session_id: RESUME_SESSION_ID });
    expect(readTask()).toMatchObject({ status: 'in_progress', owner: WORKER, claim: { launch_attempt_id: spawned[0]!.attemptId } });
  }, 60_000);

  it('ends a replace whose new agent never connects within the link limit as runtime_owner_unavailable', async () => {
    await setUpRemoteTeam('none');
    hostState({ alive: false, drained: true, run: 0, head: '', launch_attempt_id: 'attempt-dead' });
    const savedLimits = { ...REMOTE_START_LIMITS };
    // The new panel reports nothing, so the start runs out of its link limit. The limits are shortened only for this case.
    try {
      Object.assign(REMOTE_START_LIMITS, { linkMs: 200, startMs: 200 });
      panelScript = async () => {};
      // The saga does not catch the timeout thrown by writeRun; the owner maps it to runtime_owner_unavailable and keeps the message.
      await expect(recover()).resolves.toMatchObject({
        outcome: 'failed',
        error: 'runtime_owner_unavailable',
        message: 'startup_ack_timeout',
        recoveryId: RECOVERY_ID,
      });
    } finally {
      Object.assign(REMOTE_START_LIMITS, savedLimits);
    }
    expect(spawned).toHaveLength(1);
  });
});

describe('recovery decision record', () => {
  const resumed = {
    schema_version: 1,
    recovery_id: RECOVERY_ID,
    conversation: 'resumed',
    reason: null,
    session_id: RESUME_SESSION_ID,
    transcript_path: null,
  };

  it('accepts a resumed conversation with no transcript only for a remote worker', () => {
    expect(validateRecoveryConversation(resumed, RECOVERY_ID, true)).toEqual(resumed);
    expect(() => validateRecoveryConversation(resumed, RECOVERY_ID, false)).toThrow('invalid_persisted_state');
  });
});
