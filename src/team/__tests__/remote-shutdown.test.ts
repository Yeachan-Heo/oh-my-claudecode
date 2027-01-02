/**
 * Tests of the cleanup of a remote worker when its team shuts down and when a remote start is rolled back. The host is a fake: the
 * ssh transfer, the branch fetch, the bridge sync and the host registry are replaced, and the fake host answers from `hostAnswers`.
 * The team state, the remote spec, the link and the local git repository are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createWorkerWorktree } from '../git-worktree.js';
import { syncRemoteWorker } from '../remote-bridge.js';
import { fetchRemoteBranch } from '../remote-branch.js';
import { buildRemoteLaunchDescriptor, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { writeRemoteLink } from '../remote-link.js';
import { remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { transfer, type TransferReply } from '../remote-transfer.js';
import { shutdownTeamV2 } from '../runtime-v2.js';
import { disposeTeamInstanceUnderLock, reserveTeamInstance } from '../team-instance.js';
import { absPath, canonicalTeamStatePath, canonicalTeamStateRoot, TeamPaths, teamStateRoot, teamWorkspaceHash } from '../state-paths.js';
import type { TeamInstanceBinding, TeamInstanceCleanupResult, WorkerInfo } from '../types.js';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';

const tmux = vi.hoisted(() => ({
  killTeamSession: vi.fn(async () => true),
  killWorkerPanes: vi.fn(async () => undefined),
  isWorkerAlive: vi.fn(async () => false),
  getWorkerLiveness: vi.fn(async () => 'dead'),
  getOwnedWorkerLiveness: vi.fn(async () => 'dead'),
}));

vi.mock('../tmux-session.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tmux-session.js')>()),
  killTeamSession: tmux.killTeamSession,
  killWorkerPanes: tmux.killWorkerPanes,
  isWorkerAlive: tmux.isWorkerAlive,
  getWorkerLiveness: tmux.getWorkerLiveness,
  getOwnedWorkerLiveness: tmux.getOwnedWorkerLiveness,
}));
vi.mock('../remote-transfer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-transfer.js')>()),
  transfer: vi.fn(),
}));
vi.mock('../remote-branch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remote-branch.js')>()),
  fetchRemoteBranch: vi.fn(),
}));
// Without importOriginal: loading the real bridge here loads remote-launch.ts inside this mock, and its later import of the bridge then gets the real one.
// Only syncRemoteWorker is used from the bridge, so the real module is not loaded under this mock.
vi.mock('../remote-bridge.js', () => ({ syncRemoteWorker: vi.fn() }));
vi.mock('../../lib/ssh-hosts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/ssh-hosts.js')>()),
  loadSshHosts: vi.fn(),
}));
vi.mock('../team-instance.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../team-instance.js')>();
  return { ...actual, disposeTeamInstanceUnderLock: vi.fn(actual.disposeTeamInstanceUnderLock) };
});

const TEAM = 'remote-shutdown-team';
const WORKER = 'worker-1';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, 'instance-remote-shutdown');
const TEAM_INSTANCE_ID = '22222222-2222-4222-8222-222222222222';
const HOST_ID = '6f1c2b3a-0000-4000-8000-000000000009';
const OLD_HEAD = 'b'.repeat(40);
const NEW_HEAD = 'c'.repeat(40);
const HOST: SshHost = { name: 'build', host: 'build.example', scope: 'user' };
const REMOTE_PATH = '/srv/app/.omc/workers/worker-1';
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test User',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test User',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

let cwd = '';
let cliDir = '';
let steps: string[] = [];
let hostAnswers: { reachable: boolean; states: TransferReply[]; remove: TransferReply };

beforeEach(async () => {
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-shutdown-')));
  // The runtime CLI of the remote panel is a file of this case, so no case needs a build of the bridge.
  cliDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-remote-shutdown-cli-')));
  writeFileSync(join(cliDir, 'runtime-cli.cjs'), '');
  writeFileSync(join(cliDir, 'cli.cjs'), '');
  vi.stubEnv('OMC_RUNTIME_CLI_PATH', join(cliDir, 'runtime-cli.cjs'));
  vi.stubEnv('OMC_STATE_DIR', join(cwd, 'omc-state'));
  execFileSync('git', ['init', '-q'], { cwd, env: GIT_ENV, stdio: 'pipe' });
  writeFileSync(join(cwd, 'README.md'), '# test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd, env: GIT_ENV, stdio: 'pipe' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd, env: GIT_ENV, stdio: 'pipe' });

  steps = [];
  hostAnswers = { reachable: true, states: [state(1, OLD_HEAD), state(1, NEW_HEAD)], remove: stopped() };
  answerFromHost();
  vi.mocked(loadSshHosts).mockReturnValue([HOST]);
  vi.mocked(syncRemoteWorker).mockImplementation(async () => {
    steps.push('sync');
    return 0;
  });
  vi.mocked(fetchRemoteBranch).mockImplementation(async (_spec, head) => {
    steps.push('fetch');
    return { fetched_head: head };
  });
  await reserveTeam();
  writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), spec());
  await writeRemoteLink(TEAM, WORKER, cwd, {
    host: 'build',
    state: 'ended',
    since: '2027-01-01T00:00:00.000Z',
    launch_attempt_id: 'attempt-1',
    fetched_head: OLD_HEAD,
    last_error: null,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  rmSync(cwd, { recursive: true, force: true });
  rmSync(cliDir, { recursive: true, force: true });
});

function spec(): RemoteLaunchSpec {
  return {
    host: 'build',
    host_id: HOST_ID,
    repo: join(cwd, 'repo'),
    team: TEAM,
    worker: WORKER,
    worker_id: WORKER_ID,
    agent: 'claude',
    model: null,
    effort: null,
    role: null,
    base_commit: OLD_HEAD,
  };
}

function stopped(extra: Partial<TransferReply> = {}): TransferReply {
  return { event: 'stopped', ...extra };
}

function state(run: number, head?: string): TransferReply {
  return { event: 'state', alive: false, drained: true, run, ...(head === undefined ? {} : { head }) };
}

/** The fake host: it stops the agent on a keep request, reports its state, and answers a remove request with `hostAnswers.remove`. */
function answerFromHost(): void {
  vi.mocked(transfer).mockImplementation(async (_host, request) => {
    if (!hostAnswers.reachable) throw new Error('ssh: connect timed out');
    if (request.op === 'worker_state') {
      steps.push('state');
      return hostAnswers.states.shift() ?? { event: 'error', code: 'unexpected_state_request' };
    }
    if (request.mode === 'keep') {
      steps.push('keep');
      return stopped();
    }
    steps.push(request.fetched_head === undefined ? 'remove' : `remove:${String(request.fetched_head)}`);
    return hostAnswers.remove;
  });
}

function remoteWorker(worktreePath: string, branch: string): WorkerInfo {
  return {
    name: WORKER,
    index: 1,
    role: 'executor',
    assigned_tasks: [],
    worker_cli: 'claude',
    worktree_path: worktreePath,
    worktree_branch: branch,
    remote: { host: 'build', workspace: '/srv/app', worker_id: WORKER_ID },
    launch_descriptor: buildRemoteLaunchDescriptor('claude', null, remoteSpecPath(cwd, TEAM, WORKER)),
  };
}

/** A remote worker whose agent is stopped: parked with no pane, as a sleep leaves it (team-sleep.ts). */
function stoppedRemoteWorker(worktreePath: string, branch: string): WorkerInfo {
  return {
    ...remoteWorker(worktreePath, branch),
    parked: { pane_id: '%9', reason: 'sleep', interrupted: false, parked_at: '2027-01-01T00:00:00.000Z', conversation: null },
  };
}

/** Reserves the team instance, as a started team has it. */
async function reserveTeam(): Promise<void> {
  await reserveTeamInstance({ teamName: TEAM, cwd, instanceId: TEAM_INSTANCE_ID });
}

/** Writes the config of a team whose only worker is `worker`; returns the team state root. */
function writeTeamConfig(worker: WorkerInfo): string {
  const root = teamStateRoot(cwd, TEAM);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    name: TEAM,
    instance_id: TEAM_INSTANCE_ID,
    leader_cwd: cwd,
    task: 'demo',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [worker],
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    tmux_server_identity: { socket_path: join(cwd, 'tmux.sock'), server_pid: 1, process_started_at: 'linux:1' },
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    next_task_id: 1,
  }, null, 2), 'utf-8');
  return root;
}

async function shutdown(options: { force?: boolean; closedBy?: 'leader-session-ended' } = {}) {
  return shutdownTeamV2(TEAM, cwd, { timeoutMs: 0, ...options });
}

function stderrText(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => String(call[0])).join('');
}

describe('shutdownTeamV2 with a remote worker', () => {
  it('stops the agent, fetches its last commit, and only then removes the copy', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));

    await expect(shutdown()).resolves.toEqual({ outcome: 'cleaned' });

    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch', `remove:${NEW_HEAD}`]);
    expect(vi.mocked(fetchRemoteBranch).mock.calls[0]?.[1]).toBe(NEW_HEAD);
    expect(existsSync(root)).toBe(false);
  });

  it.each([false, true])('keeps a dirty copy on the host and reports its path (force: %s)', async (force) => {
    writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.remove = stopped({ kept: REMOTE_PATH, reason: 'dirty' });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await expect(shutdown({ force })).resolves.toEqual({ outcome: 'cleaned' });
      expect(stderrText(stderr)).toContain(`Unsaved work was kept on build: ${REMOTE_PATH}`);
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps a copy whose files are over the size limit on the host', async () => {
    writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.remove = stopped({ kept: REMOTE_PATH, reason: 'files_not_sent' });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await expect(shutdown()).resolves.toEqual({ outcome: 'cleaned' });
      expect(stderrText(stderr)).toContain(`Unsaved work was kept on build: ${REMOTE_PATH}`);
    } finally {
      stderr.mockRestore();
    }
  });

  it('keeps the team state when the host does not answer', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.reachable = false;

    const result = await shutdown();

    expect(result).toMatchObject({ outcome: 'failed', reason: 'worker_remote_cleanup_failed' });
    expect(result).toMatchObject({ detail: expect.stringContaining(WORKER) });
    expect(existsSync(root)).toBe(true);
    expect(vi.mocked(disposeTeamInstanceUnderLock)).not.toHaveBeenCalled();
  });

  it('keeps the team state under force when the leader session ended and the host does not answer', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.reachable = false;

    const result = await shutdown({ force: true, closedBy: 'leader-session-ended' });

    expect(result).toMatchObject({ outcome: 'failed', reason: 'worker_remote_cleanup_failed' });
    expect(existsSync(root)).toBe(true);
    expect(vi.mocked(disposeTeamInstanceUnderLock)).not.toHaveBeenCalled();
  });

  it('keeps the team state when the runtime takes over an interrupted shutdown and the host does not answer', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    const configPath = join(root, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(readFileSync(configPath, 'utf-8')),
      lifecycle_state: 'shutting_down',
      state_revision: 5,
      shutdown_attempt: {
        nonce: 'interrupted', instance_id: TEAM_INSTANCE_ID, pid: 999999,
        process_started_at: process.platform === 'darwin' ? 'darwin:1700000000:123456' : 'linux:424242',
        state_revision: 5, created_at: new Date().toISOString(),
      },
    }));
    hostAnswers.reachable = false;

    const result = await shutdownTeamV2(TEAM, cwd, {
      timeoutMs: 0, force: true, instanceId: TEAM_INSTANCE_ID, onlyIfShuttingDown: true, closedBy: 'runtime-exit',
    });

    expect(result).toMatchObject({ outcome: 'failed', reason: 'worker_remote_cleanup_failed' });
    expect(JSON.parse(readFileSync(configPath, 'utf-8')).lifecycle_state).toBe('active');
    expect(existsSync(remoteSpecPath(cwd, TEAM, WORKER))).toBe(true);
    expect(existsSync(join(root, 'workers', WORKER, 'remote-link.json'))).toBe(true);
    expect(vi.mocked(disposeTeamInstanceUnderLock)).not.toHaveBeenCalled();
  });

  it('goes on under force when the host does not answer and names the host to revoke', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.reachable = false;
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await expect(shutdown({ force: true })).resolves.toEqual({ outcome: 'cleaned' });
      expect(stderrText(stderr)).toContain(
        `Remote worker ${WORKER} on build may still run. On that host run: omc remote revoke <grant>`,
      );
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(root)).toBe(false);
  });

  it('cleans up on a second shutdown once the host answers again', async () => {
    const root = writeTeamConfig(stoppedRemoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`));
    hostAnswers.reachable = false;
    await expect(shutdown()).resolves.toMatchObject({ outcome: 'failed', reason: 'worker_remote_cleanup_failed' });
    expect(existsSync(root)).toBe(true);

    hostAnswers.reachable = true;
    steps = [];
    await expect(shutdown()).resolves.toEqual({ outcome: 'cleaned' });
    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch', `remove:${NEW_HEAD}`]);
    expect(existsSync(root)).toBe(false);
  });

  it('keeps the leader worktree with unmerged commits as preserved even though the host copy is removed', async () => {
    mkdirSync(teamStateRoot(cwd, TEAM), { recursive: true });
    const worktree = createWorkerWorktree(TEAM, WORKER, cwd);
    const root = writeTeamConfig(stoppedRemoteWorker(worktree.path, worktree.branch));
    writeFileSync(join(worktree.path, 'work.txt'), 'unmerged work\n', 'utf8');
    execFileSync('git', ['add', 'work.txt'], { cwd: worktree.path, env: GIT_ENV, stdio: 'pipe' });
    execFileSync('git', ['commit', '-q', '-m', 'unmerged'], { cwd: worktree.path, env: GIT_ENV, stdio: 'pipe' });

    await expect(shutdown()).resolves.toEqual({ outcome: 'preserved', reason: 'worktrees_preserved', workers: [] });

    expect(steps).toContain(`remove:${NEW_HEAD}`);
    expect(existsSync(root)).toBe(true);
    expect(existsSync(worktree.path)).toBe(true);
  });
});

describe('rollbackStartedNativeWorktreeStartup with a remote worker', () => {
  function instanceOf(): TeamInstanceBinding {
    return {
      instance_id: TEAM_INSTANCE_ID,
      team_name: TEAM,
      cwd,
      workspace_hash: teamWorkspaceHash(cwd, TEAM),
      state_root: canonicalTeamStateRoot(cwd, TEAM),
    };
  }

  function cleanupOf(instance: TeamInstanceBinding): TeamInstanceCleanupResult {
    const { workspace_hash: workspaceHash, instance_id: instanceId } = instance;
    return {
      outcome: 'cleaned',
      binding: instance,
      receipt: {
        schema_version: 1,
        kind: 'team-instance-cleanup',
        instance_id: instanceId,
        team_name: instance.team_name,
        cwd: instance.cwd,
        workspace_hash: workspaceHash,
        state_root: instance.state_root,
        detached_root: canonicalTeamStatePath(cwd, TeamPaths.teamInstanceDetachedRoot(workspaceHash, TEAM, instanceId)),
        receipt_path: canonicalTeamStatePath(cwd, TeamPaths.teamInstanceCleanupReceipt(workspaceHash, TEAM, instanceId)),
        phase: 'completed',
        authorization: { protocol: 'caller-owned-final-state-v1', providers: 'disposed', panes: 'disposed', worktrees: 'disposed' },
        created_at: '2027-01-01T00:00:00.000Z',
        updated_at: '2027-01-01T00:00:00.000Z',
      },
    };
  }

  function rollbackArgs(worker: WorkerInfo, instance: TeamInstanceBinding) {
    return {
      teamName: TEAM,
      cwd,
      cause: new Error('start_failed'),
      sessionName: `${TEAM}:0`,
      leaderPaneId: null,
      workerPaneIds: [],
      sessionMode: 'split-pane' as const,
      startedContainers: [{
        workerName: WORKER,
        descriptor: worker.launch_descriptor!,
        worker,
      }],
      instance,
    };
  }

  it('finishes the copy of the failed start on the host before it disposes the team state', async () => {
    const worker = remoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`);
    const root = writeTeamConfig(worker);
    const instance = instanceOf();
    vi.mocked(disposeTeamInstanceUnderLock).mockResolvedValueOnce(cleanupOf(instance));
    const { rollbackStartedNativeWorktreeStartup } = await import('../runtime-v2.js');

    await expect(rollbackStartedNativeWorktreeStartup(rollbackArgs(worker, instance))).resolves.toBeUndefined();

    expect(steps).toEqual(['keep', 'state', 'sync', 'state', 'fetch', `remove:${NEW_HEAD}`]);
    expect(vi.mocked(disposeTeamInstanceUnderLock)).toHaveBeenCalledTimes(1);
    expect(existsSync(root)).toBe(true);
  });

  it('keeps the copy and the team state when the host does not answer', async () => {
    const worker = remoteWorker(join(cwd, 'wt'), `omc-team/${TEAM}/${WORKER}`);
    const root = writeTeamConfig(worker);
    hostAnswers.reachable = false;
    const { rollbackStartedNativeWorktreeStartup } = await import('../runtime-v2.js');

    await expect(rollbackStartedNativeWorktreeStartup(rollbackArgs(worker, instanceOf()))).rejects.toThrow('worker_cleanup_incomplete');

    expect(steps).not.toContain('remove:' + NEW_HEAD);
    expect(vi.mocked(disposeTeamInstanceUnderLock)).not.toHaveBeenCalled();
    expect(existsSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)))).toBe(true);
    expect(existsSync(root)).toBe(true);
  });
});
