import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const tmuxMocks = vi.hoisted(() => {
  const state = {
    paneDeadState: '0' as '0' | '1' | 'unknown',
    serverIdentity: undefined as { socket_path: string; server_pid: number; process_started_at: string } | undefined,
    paneLiveness: new Map<string, 'alive' | 'dead' | 'unknown'>(),
  };
  return {
    tmuxExecAsync: vi.fn(async (args: string[]) => ({
      stdout: args.includes('list-panes') ? '%0\n%1\n%2\n%9\n%10\n' : '',
      stderr: '',
    })),
    tmuxCmdAsync: vi.fn(async (args: string[]): Promise<{ stdout: string; stderr: string }> => ({
      stdout: args.includes('#{pid}') ? `${process.pid}\n` : `${state.paneDeadState}\n`,
      stderr: '',
    })),
    setPaneDeadState: (value: '0' | '1' | 'unknown') => { state.paneDeadState = value; },
    setServerIdentity: (value: { socket_path: string; server_pid: number; process_started_at: string }) => { state.serverIdentity = value; },
    setPaneLiveness: (paneId: string, value: 'alive' | 'dead' | 'unknown') => { state.paneLiveness.set(paneId, value); },
    clearPaneLiveness: () => { state.paneLiveness.clear(); },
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
  };
});
vi.mock('../../cli/tmux-utils.js', () => tmuxMocks);
vi.mock('../tmux-session.js', async importOriginal => ({
  ...await importOriginal<typeof import('../tmux-session.js')>(),
  ...tmuxMocks,
}));
vi.mock('../remote-transfer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-transfer.js')>()),
  transfer: vi.fn(),
}));
vi.mock('../remote-branch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-branch.js')>()),
  fetchRemoteBranch: vi.fn(),
}));
vi.mock('../remote-bridge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-bridge.js')>()),
  syncRemoteWorker: vi.fn(),
}));
vi.mock('../../lib/ssh-hosts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ssh-hosts.js')>()),
  loadSshHosts: vi.fn(),
}));

import { reserveRecoveryRequest as persistRecoveryRequest } from '../recovery-request-store.js';
import { executeRecoverDeadWorkerV2Owner } from '../runtime-v2.js';
import { syncRemoteWorker } from '../remote-bridge.js';
import { fetchRemoteBranch } from '../remote-branch.js';
import { buildRemoteLaunchDescriptor, isRemoteLaunch, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { writeRemoteLink } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { transfer } from '../remote-transfer.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { currentStrictProcessStartIdentity } from '../team-owner-epoch.js';
import { reserveTeamInstance } from '../team-instance.js';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';

const TEAM = 'remote-team';
const WORKER = 'worker-1';
const HOST: SshHost = { name: 'build', host: 'build.example', scope: 'user' };
const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'remote-request';
const RECOVERY_ID = 'remote-recovery';
const HEAD = 'c'.repeat(40);
const WORKER_ID = remoteWorkerId(TEAM, WORKER, TEAM_INSTANCE_ID);
const TASK_IN_PROGRESS = JSON.stringify({ id: '1', subject: 'Build', description: 'Build it', status: 'in_progress', owner: WORKER, version: 1 });
const TASK_COMPLETED = JSON.stringify({ id: '1', subject: 'Build', description: 'Build it', status: 'completed', owner: WORKER, version: 2 });

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  vi.mocked(transfer).mockReset();
  vi.mocked(syncRemoteWorker).mockReset();
  vi.mocked(fetchRemoteBranch).mockReset();
  vi.mocked(loadSshHosts).mockReset();
  vi.mocked(loadSshHosts).mockReturnValue([HOST]);
  vi.mocked(syncRemoteWorker).mockResolvedValue(0);
  vi.mocked(fetchRemoteBranch).mockResolvedValue({ fetched_head: HEAD });
});

afterEach(() => {
  tmuxMocks.setPaneDeadState('0');
  tmuxMocks.clearPaneLiveness();
  if (cwd) rmSync(cwd, { recursive: true, force: true });
  cwd = '';
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
});

/** Gives the config the tmux server identity the owner fixture checks, as the sibling owner tests do. */
function persistFixtureAuthority(): void {
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  const processStartedAt = currentStrictProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture tmux process identity unavailable');
  const serverIdentity = { socket_path: join(cwd, '.omc-fixture-tmux.sock'), server_pid: process.pid, process_started_at: processStartedAt };
  tmuxMocks.setServerIdentity(serverIdentity);
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
  writeFileSync(configPath, JSON.stringify({ ...config, tmux_server_identity: serverIdentity, leader_pane_id: '%0' }));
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

/** A team with one remote worker holding one task in progress. Returns the snapshot the recovery must leave as it is. */
async function setUpRemoteTeam(): Promise<Record<string, string>> {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-recovery-')));
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: TEAM_INSTANCE_ID });
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: TEAM,
    instance_id: TEAM_INSTANCE_ID,
    leader_cwd: cwd,
    worker_count: 1,
    agent_type: 'claude',
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    lifecycle_state: 'active',
    state_revision: 3,
    workers: [{
      name: WORKER,
      index: 1,
      worker_cli: 'claude',
      role: 'executor',
      pane_id: '%1',
      replacement_generation: 1,
      worktree_path: join(cwd, 'worktree'),
      worktree_branch: `omc-team/${TEAM}/${WORKER}`,
      remote: { host: HOST.name, workspace: '/srv/app', worker_id: WORKER_ID },
      launch_descriptor: buildRemoteLaunchDescriptor('claude', null, remoteSpecPath(cwd, TEAM, WORKER)),
    }],
  }));
  const taskPath = absPath(cwd, TeamPaths.taskFile(TEAM, '1'));
  mkdirSync(dirname(taskPath), { recursive: true });
  writeFileSync(taskPath, TASK_IN_PROGRESS);
  mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
  writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), remoteSpec());
  await writeRemoteLink(TEAM, WORKER, cwd, {
    host: HOST.name,
    state: 'ended',
    since: new Date().toISOString(),
    launch_attempt_id: 'attempt-dead',
    fetched_head: null,
    last_error: null,
  });
  persistFixtureAuthority();
  persistRecoveryRequest(cwd, REQUEST_ID, {
    operation: 'recover-worker',
    workspaceHash: createHash('sha256').update(cwd).digest('hex'),
    teamName: TEAM,
    workerName: WORKER,
    instanceId: TEAM_INSTANCE_ID,
  }, RECOVERY_ID);
  return snapshot();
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
  });

  it('treats a host that refuses worker_state as an unknown liveness', async () => {
    const before = await setUpRemoteTeam();
    vi.mocked(transfer).mockResolvedValue({ event: 'error', code: 'peer_changed' });

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect(snapshot()).toEqual(before);
    expect(existsSync(modePath())).toBe(false);
  });

  it('records a reattach for a live agent and keeps that choice for a retry of the same recovery', async () => {
    await setUpRemoteTeam();
    hostState({ alive: true, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });

    const first = await recover();
    expect(first).toMatchObject({ recoveryId: RECOVERY_ID });
    expect(JSON.stringify(first)).not.toContain('not available in this version');
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'reattach', host_attempt_id: 'attempt-live' });

    // The host now reports the agent gone, but the recorded choice is read instead of asked again.
    hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-live' });
    await expect(recover()).resolves.toMatchObject({ recoveryId: RECOVERY_ID });
    expect(stateRequests()).toHaveLength(1);
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'reattach', host_attempt_id: 'attempt-live' });
  });

  it('syncs a dead agent until drained and fetches its head before it records a replace', async () => {
    await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });

    const result = await recover();
    expect(result).toMatchObject({ recoveryId: RECOVERY_ID });
    expect(JSON.stringify(result)).not.toContain('not available in this version');
    expect(syncRemoteWorker).toHaveBeenCalledWith(remoteSpecPath(cwd, TEAM, WORKER), {
      cwd,
      untilDrained: true,
      timeoutMs: 60_000,
    });
    expect(fetchRemoteBranch).toHaveBeenCalledWith(
      expect.objectContaining({ workerId: WORKER_ID, fetchedHead: null, repo: cwd }),
      HEAD,
    );
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'replace', host_attempt_id: 'attempt-dead' });
  });

  it('does not return a task the agent completed before it died', async () => {
    await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: '', launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockImplementation(async () => {
      // The sync brings the agent's final write to the leader: the task is completed there.
      writeFileSync(taskPath(), TASK_COMPLETED);
      hostState({ alive: false, drained: true, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
      return 0;
    });

    await expect(recover()).resolves.toMatchObject({ recoveryId: RECOVERY_ID });
    expect(readFileSync(taskPath(), 'utf8')).toBe(TASK_COMPLETED);
    expect(JSON.parse(readFileSync(modePath(), 'utf8'))).toEqual({ mode: 'replace', host_attempt_id: 'attempt-dead' });
  });

  it('leaves the choice open and the team unchanged when the sync of a dead agent fails', async () => {
    const before = await setUpRemoteTeam();
    hostState({ alive: false, drained: false, run: 2, head: HEAD, launch_attempt_id: 'attempt-dead' });
    vi.mocked(syncRemoteWorker).mockRejectedValue(new Error('the host lost the sync'));

    await expect(recover()).resolves.toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect(fetchRemoteBranch).not.toHaveBeenCalled();
    expect(existsSync(modePath())).toBe(false);
    expect(snapshot()).toEqual(before);
  });

  it('keeps a remote launch when the OMC CLI path moves', async () => {
    await setUpRemoteTeam();
    const descriptor = buildRemoteLaunchDescriptor('claude', null, remoteSpecPath(cwd, TEAM, WORKER));
    const moved = { ...descriptor, args: ['/moved/omc/cli.cjs', ...descriptor.args.slice(1)] };

    expect(isRemoteLaunch(moved, TEAM, WORKER, cwd)).toBe(true);
    expect(isRemoteLaunch(descriptor, TEAM, 'worker-2', cwd)).toBe(false);
  });
});
