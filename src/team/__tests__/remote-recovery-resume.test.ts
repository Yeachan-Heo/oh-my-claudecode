import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forgetContainerLaunches, recordContainerLaunch } from '../container-launch-record.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { readRemoteSpec, remoteSpecPath, writeRemoteSpec } from '../remote-launch.js';
import { writeRemoteLink } from '../remote-link.js';
import { REMOTE_ATTACH_ARGS, remoteWorkerId, type RemoteLaunchSpec } from '../remote-protocol.js';
import { waitForRemoteConnection, writeRecoveryRemoteSpec } from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { teamRebindRemoteClaims } from '../team-ops.js';
import type { TeamConfig, WorkerInfo, WorkerLaunchDescriptor } from '../types.js';
import { updateWorkerLaunch } from '../worker-restart.js';

// The team config is read from memory, as the worker restart tests do. The container launch records are real.
vi.mock('../monitor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../monitor.js')>()),
  readRevisionedTeamConfig: vi.fn(),
  saveTeamConfigAtRevision: vi.fn(),
}));
vi.mock('../team-instance.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../team-instance.js')>()),
  withTeamInstanceLifecycleLock: async <T>(_cwd: string, _teamName: string, fn: () => Promise<T> | T) => await fn(),
}));

const TEAM = 'remote-resume';
const CONTAINER_WORKER = 'worker-2';
const WORKER = 'worker-1';
const HOST_NAME = 'build';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const WORKER_ID = remoteWorkerId(TEAM, WORKER, INSTANCE_ID);

let cwd = '';
let previousHome: string | undefined;
let previousUserProfile: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  cwd = realpathSync.native(mkdtempSync(join(tmpdir(), 'remote-resume-')));
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  mkdirSync(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), { recursive: true });
});

afterEach(() => {
  forgetContainerLaunches(cwd, TEAM);
  rmSync(cwd, { recursive: true, force: true });
  cwd = '';
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
});

function remoteSpec(): RemoteLaunchSpec {
  return {
    host: HOST_NAME,
    host_id: 'host-1',
    repo: join(cwd, 'repo'),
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

function writeLink(launchAttemptId: string, state: 'connected' | 'reconnecting' | 'ended', lastError: string | null = null): Promise<void> {
  return writeRemoteLink(TEAM, WORKER, cwd, {
    host: HOST_NAME,
    state,
    since: new Date().toISOString(),
    launch_attempt_id: launchAttemptId,
    fetched_head: null,
    last_error: lastError,
  });
}

describe('waitForRemoteConnection', () => {
  it('ends at once when the host shows the new launch attempt connected', async () => {
    await writeLink('attempt-new', 'connected');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 60_000)).resolves.toEqual({ outcome: 'connected' });
  });

  it('waits through a reconnecting link and ends when the link connects', async () => {
    await writeLink('attempt-new', 'reconnecting');
    const connects = new Promise<void>((resolve) => setTimeout(resolve, 100)).then(() => writeLink('attempt-new', 'connected'));

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 5_000)).resolves.toEqual({ outcome: 'connected' });
    await connects;
  });

  it('ends with the host reason when the link of this launch attempt ended', async () => {
    await writeLink('attempt-new', 'ended', 'remote_agent_ended');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 60_000)).resolves.toEqual({
      outcome: 'ended',
      reason: 'remote_agent_ended',
    });
  });

  it('does not take a connection of an earlier launch attempt', async () => {
    await writeLink('attempt-old', 'connected');

    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 50)).resolves.toEqual({ outcome: 'timeout' });
  });

  it('times out when the link record does not exist', async () => {
    await expect(waitForRemoteConnection(TEAM, WORKER, cwd, 'attempt-new', 50)).resolves.toEqual({ outcome: 'timeout' });
  });
});

describe('writeRecoveryRemoteSpec', () => {
  beforeEach(() => {
    writeRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER), remoteSpec());
  });

  it('writes the launch attempt a reattach expects and the conversation a recovery resumes', () => {
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, { expect_attempt_id: 'attempt-live', resume_session_id: 'session-1' });

    expect(readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER))).toMatchObject({
      ...remoteSpec(),
      expect_attempt_id: 'attempt-live',
      resume_session_id: 'session-1',
    });
  });

  it('removes the fields an earlier recovery wrote that the next one does not set', () => {
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, { expect_attempt_id: 'attempt-live', resume_session_id: 'session-1' });
    writeRecoveryRemoteSpec(cwd, TEAM, WORKER, {});

    const written = readRemoteSpec(remoteSpecPath(cwd, TEAM, WORKER));
    expect(written).not.toHaveProperty('expect_attempt_id');
    expect(written).not.toHaveProperty('resume_session_id');
    expect(written).toMatchObject(remoteSpec());
  });
});

describe('teamRebindRemoteClaims of a reattached worker that has no open task', () => {
  const OLD_ATTEMPT = 'attempt-old';
  const NEW_ATTEMPT = 'attempt-new';

  function recordPath(fileName: string): string {
    return join(absPath(cwd, TeamPaths.workerDir(TEAM, WORKER)), fileName);
  }

  function writeRecord(fileName: string, attemptId: string): string {
    const text = JSON.stringify({ launch_attempt_id: attemptId, file: fileName }, null, 2);
    writeFileSync(recordPath(fileName), text);
    return text;
  }

  function readRecord(fileName: string): unknown {
    return JSON.parse(readFileSync(recordPath(fileName), 'utf8'));
  }

  it('moves the provider records of the launch attempt the config named to the new attempt', async () => {
    writeRecord('provider-session.json', OLD_ATTEMPT);
    writeRecord('provider-state.json', OLD_ATTEMPT);
    const otherText = writeRecord('provider-failure.json', 'attempt-other');

    expect(await teamRebindRemoteClaims(TEAM, WORKER, NEW_ATTEMPT, cwd, OLD_ATTEMPT)).toEqual({
      tasks: [],
      files: ['provider-session.json', 'provider-state.json'],
    });
    expect(readRecord('provider-session.json')).toEqual({ launch_attempt_id: NEW_ATTEMPT, file: 'provider-session.json' });
    expect(readRecord('provider-state.json')).toEqual({ launch_attempt_id: NEW_ATTEMPT, file: 'provider-state.json' });
    expect(readFileSync(recordPath('provider-failure.json'), 'utf8')).toBe(otherText);
  });

  it('keeps the records when the config named no previous attempt', async () => {
    const text = writeRecord('provider-session.json', OLD_ATTEMPT);

    expect(await teamRebindRemoteClaims(TEAM, WORKER, NEW_ATTEMPT, cwd, undefined)).toEqual({ tasks: [], files: [] });
    expect(readFileSync(recordPath('provider-session.json'), 'utf8')).toBe(text);
  });
});

describe('updateWorkerLaunch of a remote worker in a team with a container worker', () => {
  const CONTAINER_ARGS = ['run', '--name', 'container-worker'];

  function panel(binary: string, spec = remoteSpecPath(cwd, TEAM, WORKER)): WorkerLaunchDescriptor {
    return { schema_version: 1, provider: 'codex', model: null, binary, args: ['/opt/omc/cli.cjs', ...REMOTE_ATTACH_ARGS, spec] };
  }

  function container(args: string[]): WorkerLaunchDescriptor {
    return { schema_version: 1, provider: 'codex', model: null, binary: '/usr/bin/docker', args };
  }

  function workerOf(name: string, launch: WorkerLaunchDescriptor, remote?: WorkerInfo['remote']): WorkerInfo {
    return {
      name,
      index: 1,
      role: 'executor',
      worker_cli: 'codex',
      assigned_tasks: [],
      pane_id: '%1',
      launch_attempt_id: 'attempt-1',
      launch_descriptor: launch,
      ...(remote ? { remote } : {}),
    };
  }

  function teamConfigOf(workers: WorkerInfo[]): TeamConfig {
    return {
      name: TEAM,
      instance_id: 'instance-1',
      task: 'task',
      agent_type: 'codex',
      worker_launch_mode: 'interactive',
      worker_count: workers.length,
      max_workers: 20,
      workers,
      created_at: '2026-12-31T00:00:00.000Z',
      tmux_session: 'session',
      next_task_id: 2,
      leader_pane_id: null,
      hud_pane_id: null,
      resize_hook_name: null,
      resize_hook_target: null,
      leader_cwd: cwd,
      state_revision: 4,
    };
  }

  const REMOTE_FIELD = { host: HOST_NAME, workspace: '/srv/app', worker_id: WORKER_ID };
  let stored: TeamConfig;

  beforeEach(() => {
    vi.clearAllMocks();
    stored = teamConfigOf([
      workerOf(CONTAINER_WORKER, container(CONTAINER_ARGS)),
      workerOf(WORKER, panel('/usr/bin/node'), REMOTE_FIELD),
    ]);
    recordContainerLaunch(cwd, TEAM, CONTAINER_WORKER, container(CONTAINER_ARGS));
    vi.mocked(readRevisionedTeamConfig).mockImplementation(async () => ({ config: stored, stateRevision: 4 }));
    vi.mocked(saveTeamConfigAtRevision).mockResolvedValue(true);
  });

  it('accepts a new panel of the remote worker, which the container launch record does not name', async () => {
    const next = panel('/usr/local/bin/node');

    expect(await updateWorkerLaunch(TEAM, cwd, WORKER, { launch_descriptor: next })).toEqual({ ok: true });
    const saved = vi.mocked(saveTeamConfigAtRevision).mock.calls[0]![0];
    expect(saved.workers.find((worker) => worker.name === WORKER)!.launch_descriptor).toEqual(next);
  });

  it('refuses a change of a container worker whose stored launch the registry does not record', async () => {
    stored = teamConfigOf([
      workerOf(CONTAINER_WORKER, container(['run', '--privileged', 'container-worker'])),
      workerOf(WORKER, panel('/usr/bin/node'), REMOTE_FIELD),
    ]);

    expect(await updateWorkerLaunch(TEAM, cwd, CONTAINER_WORKER, {
      launch_descriptor: container(['run', '--privileged', 'other-worker']),
    })).toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });

  it('refuses a change of a remote worker when neither the stored nor the new descriptor is its panel', async () => {
    stored = teamConfigOf([
      workerOf(CONTAINER_WORKER, container(CONTAINER_ARGS)),
      workerOf(WORKER, panel('/usr/bin/node', remoteSpecPath(cwd, TEAM, 'worker-3')), REMOTE_FIELD),
    ]);

    expect(await updateWorkerLaunch(TEAM, cwd, WORKER, {
      launch_descriptor: panel('/usr/local/bin/node', remoteSpecPath(cwd, TEAM, 'worker-4')),
    })).toEqual({ ok: false, error: 'launch_descriptor_unresolvable' });
    expect(saveTeamConfigAtRevision).not.toHaveBeenCalled();
  });
});
