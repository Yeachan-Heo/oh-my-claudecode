import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { readFileSync, realpathSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { readRevisionedTeamConfig } from '../monitor.js';
import { parkRemoteWorker, type RemoteFinalizeResult } from '../remote-launch.js';
import { recoverDeadWorkerV2 } from '../runtime-v2.js';
import { retryTeamTask } from '../task-retry.js';
import { teamCommandErrorText } from '../team-command-errors.js';
import { teamReadConfig } from '../team-ops.js';
import {
  loadWorkerLaunchAttempt,
  observeWorkerLaunchProvider,
  terminateWorkerLaunchProvider,
  withWorkerLaunchAttemptFence,
  type WorkerLaunchAttempt,
} from '../worker-launch-ack.js';
import { updateWorkerLaunch } from '../worker-restart.js';
import type {
  RecoverDeadWorkerV2Result,
  TeamConfig,
  TeamTaskV2,
  WorkerInfo,
  WorkerLaunchDescriptor,
} from '../types.js';

// Only the host calls of the remote launch module are replaced; its other exports (for example isRemoteLaunch) stay real.
vi.mock('../remote-launch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../remote-launch.js')>(),
  parkRemoteWorker: vi.fn(),
  finalizeRemoteWorker: vi.fn(async (): Promise<RemoteFinalizeResult> => ({ outcome: 'removed', warnings: [] })),
}));
// The team config is read from memory, because a remote worker's `remote` field is set in the config this test builds.
vi.mock('../monitor.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../monitor.js')>(),
  readRevisionedTeamConfig: vi.fn(),
}));
vi.mock('../team-ops.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../team-ops.js')>(),
  teamReadConfig: vi.fn(),
}));
vi.mock('../worker-restart.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../worker-restart.js')>(),
  updateWorkerLaunch: vi.fn(),
}));
vi.mock('../runtime-v2.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime-v2.js')>(),
  recoverDeadWorkerV2: vi.fn(),
}));
vi.mock('../worker-launch-ack.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../worker-launch-ack.js')>(),
  loadWorkerLaunchAttempt: vi.fn(),
  observeWorkerLaunchProvider: vi.fn(),
  terminateWorkerLaunchProvider: vi.fn(),
  withWorkerLaunchAttemptFence: vi.fn(),
}));

const TEAM = 'remote-retry-team';
const WORKER = 'worker-1';
const AT = '2026-03-06T00:00:00.000Z';
const REMOTE: NonNullable<WorkerInfo['remote']> = {
  host: 'build',
  workspace: '/srv/app',
  worker_id: 'remote-retry-team-worker-1-0123456789abcdef',
};
const DESCRIPTOR: WorkerLaunchDescriptor = {
  schema_version: 1,
  provider: 'claude',
  model: 'sonnet',
  binary: 'claude',
  args: ['--model', 'sonnet'],
};
const attempt = { attempt_id: 'att-1' } as WorkerLaunchAttempt;

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let previousOmcWorker: string | undefined;
let previousOmxWorker: string | undefined;
/** Steps the retry ran, in order: the host stop, the panel kill, the config write and the start. */
let steps: string[];
/** Set by the panel kill, so the provider reads as dead once it ran. */
let panelKilled: boolean;
/** The team config the mocked readers return. */
let workerConfig: TeamConfig;

beforeEach(async () => {
  cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-team-remote-retry-')));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  previousOmcWorker = process.env.OMC_TEAM_WORKER;
  previousOmxWorker = process.env.OMX_TEAM_WORKER;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_TEAM_WORKER;
  delete process.env.OMX_TEAM_WORKER;

  vi.resetAllMocks();
  steps = [];
  panelKilled = false;
  workerConfig = teamConfig({ workers: [worker({ remote: REMOTE })] });

  vi.mocked(readRevisionedTeamConfig).mockImplementation(async () => ({ config: workerConfig, stateRevision: 4 }));
  vi.mocked(teamReadConfig).mockImplementation(async () => workerConfig);
  vi.mocked(parkRemoteWorker).mockImplementation(async () => {
    steps.push('park');
    return { missing: false };
  });
  vi.mocked(loadWorkerLaunchAttempt).mockResolvedValue(attempt);
  vi.mocked(observeWorkerLaunchProvider).mockImplementation(async () => (panelKilled ? 'dead' : 'alive'));
  vi.mocked(terminateWorkerLaunchProvider).mockImplementation(async () => {
    panelKilled = true;
    steps.push('kill');
    return true;
  });
  vi.mocked(withWorkerLaunchAttemptFence).mockImplementation(async (_attempt, fn) => ({ ok: true, value: await fn() }));
  vi.mocked(updateWorkerLaunch).mockImplementation(async () => {
    steps.push('config');
    return { ok: true };
  });
  vi.mocked(recoverDeadWorkerV2).mockImplementation(async () => {
    steps.push('start');
    return recovered();
  });

  await mkdir(tasksDir(), { recursive: true });
  await mkdir(join(getOmcRoot(cwd), 'state', 'team', TEAM), { recursive: true });
  await writeFile(configPath(), JSON.stringify({
    name: TEAM,
    task: 'remote retry',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: ['2'], launch_descriptor: DESCRIPTOR }],
    created_at: AT,
    next_task_id: 3,
  }, null, 2));
});

afterEach(async () => {
  restoreEnv('HOME', previousHome);
  restoreEnv('USERPROFILE', previousUserProfile);
  restoreEnv('OMC_STATE_DIR', previousOmcStateDir);
  restoreEnv('OMC_TEAM_WORKER', previousOmcWorker);
  restoreEnv('OMX_TEAM_WORKER', previousOmxWorker);
  await rm(cwd, { recursive: true, force: true });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function configPath(): string {
  return join(getOmcRoot(cwd), 'state', 'team', TEAM, 'config.json');
}

function tasksDir(): string {
  return join(getOmcRoot(cwd), 'state', 'team', TEAM, 'tasks');
}

function taskPath(taskId: string): string {
  return join(tasksDir(), `task-${taskId}.json`);
}

function worker(overrides: Partial<WorkerInfo> = {}): WorkerInfo {
  return {
    name: WORKER,
    index: 1,
    role: 'executor',
    worker_cli: 'claude',
    assigned_tasks: ['2'],
    pane_id: '%1',
    launch_attempt_id: 'att-1',
    launch_descriptor: DESCRIPTOR,
    ...overrides,
  };
}

function teamConfig(overrides: Partial<TeamConfig> = {}): TeamConfig {
  return {
    name: TEAM,
    instance_id: 'instance-1',
    task: 'remote retry',
    agent_type: 'executor',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [worker()],
    created_at: AT,
    tmux_session: 'session',
    next_task_id: 3,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    leader_cwd: cwd,
    state_revision: 4,
    ...overrides,
  };
}

/** Writes task 2 as failed after two failures, which is under the limit of three. */
async function writeFailedTask(): Promise<void> {
  const failure = { at: AT, worker: WORKER, reason: 'tests red', source: 'worker' as const };
  await writeFile(taskPath('2'), JSON.stringify({
    id: '2',
    subject: 'Retry check',
    description: 'Exercise retrying a failed task on a remote worker',
    status: 'failed',
    owner: WORKER,
    created_at: AT,
    version: 1,
    error: 'tests red',
    failure_record: { count: 2, total: 2, failures: [failure, failure], retries: [] },
  }, null, 2));
}

function readStatus(taskId: string): string {
  return (JSON.parse(readFileSync(taskPath(taskId), 'utf8')) as TeamTaskV2).status;
}

function recovered(): RecoverDeadWorkerV2Result {
  return {
    outcome: 'recovered',
    committed: true,
    requestId: 'request-a',
    recoveryId: 'recovery-a',
    teamName: TEAM,
    workerName: WORKER,
    updatedAt: AT,
    oldPaneId: null,
    newPaneId: '%2',
    requeuedTaskIds: [],
    continuationSequenceByTask: {},
    stateRevision: 2,
    activation: 'active',
    manifestSync: 'synced',
    servicesSync: 'synced',
    warnings: [],
  };
}

function retry(extra: { model?: string; reasoningEffort?: string } = {}) {
  return retryTeamTask({ teamName: TEAM, cwd, taskId: '2', ...extra });
}

describe('retryTeamTask on a remote worker', () => {
  it('stops the agent on the host before the panel is killed, then starts one new launch', async () => {
    await writeFailedTask();

    expect(await retry()).toMatchObject({ ok: true, taskId: '2', worker: WORKER });
    expect(parkRemoteWorker).toHaveBeenCalledTimes(1);
    expect(parkRemoteWorker).toHaveBeenCalledWith(
      expect.objectContaining({ name: WORKER, remote: REMOTE }),
      { teamName: TEAM, cwd },
    );
    expect(terminateWorkerLaunchProvider).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['park', 'kill', 'config', 'start']);
  });

  it('parks the agent on the host even when the panel is already dead', async () => {
    await writeFailedTask();
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('dead');

    expect(await retry()).toMatchObject({ ok: true });
    expect(parkRemoteWorker).toHaveBeenCalledTimes(1);
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(steps).toEqual(['park', 'config', 'start']);
  });

  it('keeps the panel and the failed task when the host does not confirm the stop', async () => {
    await writeFailedTask();
    vi.mocked(parkRemoteWorker).mockImplementationOnce(async () => {
      steps.push('park');
      throw new Error('ssh: connection timed out');
    });

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_remote_stop_unverified:host_error',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER },
    });
    expect(steps).toEqual(['park']);
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(readStatus('2')).toBe('failed');
  });

  it('leaves the host and the failed task alone when the panel state is unknown', async () => {
    await writeFailedTask();
    vi.mocked(observeWorkerLaunchProvider).mockResolvedValue('unknown');

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_liveness_unknown',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER },
    });
    expect(parkRemoteWorker).not.toHaveBeenCalled();
    expect(steps).toEqual([]);
    expect(readStatus('2')).toBe('failed');
  });

  it('keeps the panel and the failed task when the host reports the worker missing', async () => {
    await writeFailedTask();
    vi.mocked(parkRemoteWorker).mockImplementationOnce(async () => {
      steps.push('park');
      return { missing: true };
    });

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_remote_stop_unverified:worker_missing',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER },
    });
    expect(steps).toEqual(['park']);
    expect(terminateWorkerLaunchProvider).not.toHaveBeenCalled();
    expect(readStatus('2')).toBe('failed');
  });

  it.each([{ model: 'opus' }, { reasoningEffort: 'high' }])(
    'refuses %o for a remote worker before anything is stopped, and leaves the task failed',
    async (extra) => {
      await writeFailedTask();

      expect(await retry(extra)).toEqual({
        ok: false,
        error: 'remote_launch_settings_fixed',
        context: { team: TEAM, task: '2', command: 'retry', worker: WORKER },
      });
      expect(steps).toEqual([]);
      expect(readStatus('2')).toBe('failed');
    },
  );

  it('leaves a local worker alone: the host is not asked and the panel is killed as before', async () => {
    workerConfig = teamConfig();
    await writeFailedTask();

    expect(await retry()).toMatchObject({ ok: true });
    expect(parkRemoteWorker).not.toHaveBeenCalled();
    expect(steps).toEqual(['kill', 'config', 'start']);
  });

  it('tells the user that the host did not confirm a remote stop, names the cause, and that nothing was started again', () => {
    expect(teamCommandErrorText('worker_remote_stop_unverified:worker_missing', { worker: WORKER })).toBe(
      'worker-1 did not stop on its host (worker_missing), so nothing was started again. Check the connection to the host and the grant, then run the same command again.',
    );
  });

  it('names the worker and the new team in the refusal of a model or effort change', () => {
    expect(teamCommandErrorText('remote_launch_settings_fixed', { worker: WORKER })).toBe(
      'The model and effort of remote worker worker-1 cannot be changed. Start a new team to use another model or effort.',
    );
  });
});
