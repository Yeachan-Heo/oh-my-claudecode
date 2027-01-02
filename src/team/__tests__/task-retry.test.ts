import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { registerCustomProviders } from '../custom-providers.js';
import { withProcessIdentityFileLock } from '../process-identity-lock.js';
import type { CustomProviderName } from '../providers.js';
import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import { recoverDeadWorkerV2 } from '../runtime-v2.js';
import { retryTeamTask, taskRetryLockPath } from '../task-retry.js';
import { teamCommandErrorText } from '../team-command-errors.js';
import { stopWorkerProvider, updateWorkerLaunch } from '../worker-restart.js';
import type { RecoverDeadWorkerV2Result, TeamTaskV2, WorkerLaunchDescriptor } from '../types.js';

vi.mock('../worker-restart.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../worker-restart.js')>(),
  stopWorkerProvider: vi.fn(),
  updateWorkerLaunch: vi.fn(),
}));
vi.mock('../runtime-v2.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime-v2.js')>(),
  recoverDeadWorkerV2: vi.fn(),
}));
vi.mock('../runtime-checkpoint.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime-checkpoint.js')>(),
  ensureRuntimeCheckpoints: vi.fn(),
}));

const TEAM = 'task-retry-team';
const WORKER = 'worker-1';
const AT = '2026-03-06T00:00:00.000Z';
const DESCRIPTOR: WorkerLaunchDescriptor = {
  schema_version: 1,
  provider: 'claude',
  model: 'sonnet',
  binary: 'claude',
  args: ['--model', 'sonnet'],
};
const ACP_DESCRIPTOR: WorkerLaunchDescriptor = {
  schema_version: 1,
  provider: 'codex',
  model: null,
  binary: 'node',
  args: ['--acp-worker'],
  transport: 'acp',
};

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let previousOmcWorker: string | undefined;
let previousOmxWorker: string | undefined;
let previousPluginRoot: string | undefined;
/** Steps the retry ran, in order, from the mocks of the stop, the config write and the start. */
let steps: string[];

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-team-task-retry-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  previousOmcWorker = process.env.OMC_TEAM_WORKER;
  previousOmxWorker = process.env.OMX_TEAM_WORKER;
  previousPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  delete process.env.OMC_TEAM_WORKER;
  delete process.env.OMX_TEAM_WORKER;
  // The plugin root changes the PowerShell form when omc is not on PATH, so each test starts without it.
  delete process.env.CLAUDE_PLUGIN_ROOT;
  vi.clearAllMocks();
  steps = [];
  vi.mocked(stopWorkerProvider).mockImplementation(async () => {
    steps.push('stop');
    return { ok: true };
  });
  vi.mocked(updateWorkerLaunch).mockImplementation(async () => {
    steps.push('config');
    return { ok: true };
  });
  vi.mocked(recoverDeadWorkerV2).mockImplementation(async () => {
    steps.push('recover');
    return recovered();
  });
  vi.mocked(ensureRuntimeCheckpoints).mockImplementation(async () => []);
  await setupTeam();
});

afterEach(async () => {
  restoreEnv('HOME', previousHome);
  restoreEnv('USERPROFILE', previousUserProfile);
  restoreEnv('OMC_STATE_DIR', previousOmcStateDir);
  restoreEnv('OMC_TEAM_WORKER', previousOmcWorker);
  restoreEnv('OMX_TEAM_WORKER', previousOmxWorker);
  restoreEnv('CLAUDE_PLUGIN_ROOT', previousPluginRoot);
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

async function setupTeam(): Promise<void> {
  await mkdir(tasksDir(), { recursive: true });
  await mkdir(join(getOmcRoot(cwd), 'state', 'team', TEAM), { recursive: true });
  await writeFile(configPath(), JSON.stringify({
    name: TEAM,
    task: 'task retry',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: ['5'], launch_descriptor: DESCRIPTOR }],
    created_at: AT,
    next_task_id: 6,
  }, null, 2));
}

async function setConfig(patch: Record<string, unknown>): Promise<void> {
  const config = JSON.parse(await readFile(configPath(), 'utf8')) as Record<string, unknown>;
  await writeFile(configPath(), JSON.stringify({ ...config, ...patch }, null, 2));
}

function failure(reason: string) {
  return { at: AT, worker: WORKER, reason, source: 'worker' as const };
}

/** Writes a task of the team. A failed task carries `failures` recorded failures and `total` in all. */
async function writeTask(id: string, status: TeamTaskV2['status'], extra: Record<string, unknown> = {}): Promise<void> {
  await mkdir(tasksDir(), { recursive: true });
  await writeFile(taskPath(id), JSON.stringify({
    id,
    subject: 'Retry check',
    description: 'Exercise retrying a failed task',
    status,
    owner: WORKER,
    created_at: AT,
    version: 1,
    ...extra,
  }, null, 2));
}

/** Task 2 failed twice: one failure is still under the limit of 3. */
async function writeFailedTask(extra: Record<string, unknown> = {}): Promise<void> {
  await writeTask('2', 'failed', {
    error: 'tests red',
    failure_record: { count: 2, total: 2, failures: [failure('tests red'), failure('tests red')], retries: [] },
    ...extra,
  });
}

function readStatus(taskId: string): string {
  return (JSON.parse(readFileSync(taskPath(taskId), 'utf8')) as TeamTaskV2).status;
}

function readRaw(taskId: string): Promise<string> {
  return readFile(taskPath(taskId), 'utf8');
}

async function readRetries(taskId: string): Promise<unknown[]> {
  const task = JSON.parse(await readRaw(taskId)) as TeamTaskV2;
  return task.failure_record?.retries ?? [];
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

function notStarted(error: 'spawn_failed'): RecoverDeadWorkerV2Result {
  return {
    outcome: 'failed',
    committed: false,
    requestId: 'request-b',
    recoveryId: '',
    teamName: TEAM,
    workerName: WORKER,
    updatedAt: AT,
    error,
  };
}

function retry(extra: { model?: string; reasoningEffort?: string; overrideReason?: string } = {}) {
  return retryTeamTask({ teamName: TEAM, cwd, taskId: '2', ...extra });
}

describe('retryTeamTask', () => {
  it('stops the worker, reopens the task, writes the new launch and starts the worker, in that order', async () => {
    await writeFailedTask();
    const statusAt: Record<string, string> = {};
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      statusAt.stop = readStatus('2');
      return { ok: true };
    });
    vi.mocked(updateWorkerLaunch).mockImplementationOnce(async () => {
      steps.push('config');
      statusAt.config = readStatus('2');
      return { ok: true };
    });

    const result = await retry({ model: 'opus' });

    expect(steps).toEqual(['stop', 'config', 'recover']);
    expect(statusAt).toEqual({ stop: 'failed', config: 'pending' });
    expect(result).toEqual({ ok: true, taskId: '2', worker: WORKER, attempt: 3, model: 'opus' });
    expect(vi.mocked(updateWorkerLaunch).mock.calls[0]?.[3]).toMatchObject({
      launch: { from: DESCRIPTOR, to: { model: 'opus', args: ['--model', 'opus'] } },
      add_assigned_tasks: ['2'],
    });
    expect(await readRetries('2')).toEqual([expect.objectContaining({ worker: WORKER, after_failures: 2, model: 'opus' })]);
  });

  it('refuses an invalid model before anything is stopped, and leaves the task alone', async () => {
    await writeFailedTask();
    const before = await readRaw('2');

    expect(await retry({ model: 'bad model' })).toMatchObject({
      ok: false,
      error: 'invalid_model',
      context: { team: TEAM, task: '2', value: 'bad model' },
    });
    expect(steps).toEqual([]);
    expect(await readRaw('2')).toBe(before);
  });

  it('refuses a worker that works on another task, and stops nothing', async () => {
    await writeFailedTask();
    await writeTask('5', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_busy',
      context: { worker: WORKER, task: '5' },
    });
    expect(steps).toEqual([]);
    expect(readStatus('2')).toBe('failed');
  });

  it('refuses a team with a recovery in progress, and stops nothing', async () => {
    await writeFailedTask();
    await setConfig({ active_recovery: { recovery_id: 'recovery-a', worker_name: WORKER } });

    expect(await retry()).toMatchObject({ ok: false, error: 'team_mutation_busy' });
    expect(steps).toEqual([]);
  });

  it('refuses a task that is not failed, and stops nothing', async () => {
    await writeTask('2', 'completed');

    expect(await retry()).toEqual({
      ok: false,
      error: 'task_not_failed',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER, status: 'completed' },
    });
    expect(steps).toEqual([]);
  });

  it('refuses a task at the failure limit without a reason, and accepts it with one', async () => {
    await writeFailedTask({
      failure_record: { count: 3, total: 3, failures: [failure('tests red'), failure('lint red'), failure('types red')], retries: [] },
    });

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'task_blocked_after_failures',
      context: { task: '2', count: 3, failures: ['tests red', 'lint red', 'types red'] },
    });
    expect(steps).toEqual([]);

    expect(await retry({ overrideReason: 'use the new schema dump' })).toMatchObject({ ok: true, attempt: 4 });
    expect(steps).toEqual(['stop', 'config', 'recover']);
  });

  it('refuses a leader command issued from a team worker', async () => {
    await writeFailedTask();
    process.env.OMC_TEAM_WORKER = `${TEAM}/${WORKER}`;

    expect(await retry()).toMatchObject({ ok: false, error: 'leader_only' });
    expect(steps).toEqual([]);
  });

  it('gives a checkpoint and one recovery to a task claimed between the check and the stop, and leaves the failed task failed', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('5', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });
      return { ok: true };
    });
    vi.mocked(ensureRuntimeCheckpoints).mockResolvedValueOnce([
      { taskId: '5', ok: true, action: 'published', sequence: 1, path: 'checkpoint.json', previousPayloadIncluded: false },
    ]);

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_busy',
      context: { worker: WORKER, task: '5' },
    });
    expect(vi.mocked(ensureRuntimeCheckpoints)).toHaveBeenCalledWith(TEAM, WORKER, cwd, 'worker_stopped');
    expect(vi.mocked(recoverDeadWorkerV2)).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['stop', 'recover']);
    expect(readStatus('2')).toBe('failed');
  });

  it('reports a checkpoint error of the claimed task as worker_stopped_with_task, not as worker_busy', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('5', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });
      return { ok: true };
    });
    vi.mocked(ensureRuntimeCheckpoints).mockResolvedValueOnce([{ taskId: '5', ok: false, error: 'malformed' }]);

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_stopped_with_task',
      context: { worker: WORKER, task: '5', code: 'malformed' },
    });
    expect(vi.mocked(recoverDeadWorkerV2)).not.toHaveBeenCalled();
    expect(steps).toEqual(['stop']);
    expect(readStatus('2')).toBe('failed');
  });

  it('reports a failed recovery of the claimed task as worker_stopped_with_task, and leaves the failed task failed', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('5', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });
      return { ok: true };
    });
    vi.mocked(recoverDeadWorkerV2).mockImplementationOnce(async () => {
      steps.push('recover');
      return notStarted('spawn_failed');
    });

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_stopped_with_task',
      context: { worker: WORKER, task: '5', code: 'spawn_failed' },
    });
    expect(steps).toEqual(['stop', 'recover']);
    expect(readStatus('2')).toBe('failed');
  });

  it('leaves the task unchanged when the worker liveness is unknown', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      return { ok: false, error: 'worker_liveness_unknown' };
    });
    const before = await readRaw('2');

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_liveness_unknown',
      context: { worker: WORKER },
    });
    expect(steps).toEqual(['stop']);
    expect(await readRaw('2')).toBe(before);
  });

  it('records one retry when the start failed and the same command runs again', async () => {
    await writeFailedTask();
    vi.mocked(recoverDeadWorkerV2).mockImplementationOnce(async () => {
      steps.push('recover');
      return notStarted('spawn_failed');
    });

    expect(await retry({ model: 'opus' })).toMatchObject({
      ok: false,
      error: 'retry_worker_not_started',
      context: { worker: WORKER, task: '2', code: 'spawn_failed' },
    });
    expect(readStatus('2')).toBe('pending');

    expect(await retry({ model: 'opus' })).toEqual({ ok: true, taskId: '2', worker: WORKER, attempt: 3, model: 'opus' });
    expect(await readRetries('2')).toHaveLength(1);
  });

  /** Completes task 2 while the worker stops, so the reopen that follows refuses it. */
  function completeTaskWhileStopping(): void {
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('2', 'completed');
      return { ok: true };
    });
  }

  /** The config write fails after the worker stopped; nothing is written to the config. */
  function failConfigWriteAfterStop(): void {
    vi.mocked(updateWorkerLaunch).mockImplementationOnce(async () => {
      steps.push('config');
      return { ok: false, error: 'config_commit_failed' };
    });
  }

  it('starts the stopped worker again on its current launch when the reopen refuses, and reports the refusal', async () => {
    await writeFailedTask();
    completeTaskWhileStopping();

    expect(await retry({ model: 'opus' })).toMatchObject({
      ok: false,
      error: 'task_not_failed',
      context: { worker: WORKER, task: '2', status: 'completed' },
    });
    expect(steps).toEqual(['stop', 'recover']);
    expect(vi.mocked(updateWorkerLaunch)).not.toHaveBeenCalled();
    expect(vi.mocked(recoverDeadWorkerV2)).toHaveBeenCalledWith(TEAM, cwd, expect.objectContaining({ workerName: WORKER }));
    expect(readStatus('2')).toBe('completed');
  });

  it('starts the stopped worker again on its current launch when the config write fails, and reports the write error', async () => {
    await writeFailedTask();
    failConfigWriteAfterStop();

    expect(await retry({ model: 'opus' })).toMatchObject({
      ok: false,
      error: 'retry_refused_after_reopen',
      context: { worker: WORKER, task: '2', code: 'config_commit_failed' },
    });
    expect(steps).toEqual(['stop', 'config', 'recover']);
    expect(readStatus('2')).toBe('pending');
  });

  it('reports worker_stopped_with_task when the start after a refused reopen fails', async () => {
    await writeFailedTask();
    completeTaskWhileStopping();
    vi.mocked(recoverDeadWorkerV2).mockImplementationOnce(async () => {
      steps.push('recover');
      return notStarted('spawn_failed');
    });

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_stopped_with_task',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER, code: 'spawn_failed' },
    });
    expect(steps).toEqual(['stop', 'recover']);
  });

  it('reports worker_stopped_with_task when the start after a failed config write fails', async () => {
    await writeFailedTask();
    failConfigWriteAfterStop();
    vi.mocked(recoverDeadWorkerV2).mockImplementationOnce(async () => {
      steps.push('recover');
      return notStarted('spawn_failed');
    });

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'worker_stopped_with_task',
      context: { worker: WORKER, task: '2', code: 'spawn_failed' },
    });
    expect(steps).toEqual(['stop', 'config', 'recover']);
  });

  it('starts the worker again when the config write throws after the stop, and reports the refusal with its code', async () => {
    await writeFailedTask();
    vi.mocked(updateWorkerLaunch).mockImplementationOnce(async () => {
      steps.push('config');
      throw new Error('process_identity_lock_timeout');
    });

    expect(await retry({ model: 'opus' })).toEqual({
      ok: false,
      error: 'retry_refused_after_reopen',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER, code: 'process_identity_lock_timeout' },
    });
    expect(steps).toEqual(['stop', 'config', 'recover']);
    expect(readStatus('2')).toBe('pending');
  });

  it('reports worker_stopped_with_task when a throw after the stop is followed by a start that fails', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('5', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });
      return { ok: true };
    });
    vi.mocked(ensureRuntimeCheckpoints).mockRejectedValueOnce(new Error('checkpoint_io'));
    vi.mocked(recoverDeadWorkerV2).mockImplementationOnce(async () => {
      steps.push('recover');
      return notStarted('spawn_failed');
    });

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_stopped_with_task',
      context: { team: TEAM, task: '5', command: 'retry', worker: WORKER, code: 'spawn_failed' },
    });
    expect(steps).toEqual(['stop', 'recover']);
    expect(readStatus('2')).toBe('failed');
  });

  it('reports retry_worker_not_started when the start throws after the new launch is written and the start again fails', async () => {
    await writeFailedTask();
    vi.mocked(recoverDeadWorkerV2)
      .mockImplementationOnce(async () => {
        steps.push('recover');
        throw new Error('runtime_owner_unavailable');
      })
      .mockImplementationOnce(async () => {
        steps.push('recover');
        return notStarted('spawn_failed');
      });

    expect(await retry({ model: 'opus' })).toEqual({
      ok: false,
      error: 'retry_worker_not_started',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER, code: 'spawn_failed' },
    });
    expect(steps).toEqual(['stop', 'config', 'recover', 'recover']);
    expect(readStatus('2')).toBe('pending');
  });

  it('never answers team_mutation_busy after the stop, and its refusal text does not say that nothing was stopped', async () => {
    await writeFailedTask();
    vi.mocked(updateWorkerLaunch).mockImplementationOnce(async () => {
      steps.push('config');
      return { ok: false, error: 'team_mutation_busy' };
    });

    const result = await retry({ model: 'opus' });
    expect(result).toMatchObject({
      ok: false,
      error: 'retry_refused_after_reopen',
      context: { worker: WORKER, task: '2', code: 'team_mutation_busy' },
    });
    if (result.ok) throw new Error('expected a refusal');
    expect(teamCommandErrorText(result.error, result.context)).not.toContain('Nothing was stopped');
    expect(steps).toEqual(['stop', 'config', 'recover']);
  });

  it('registers the team custom providers before it resolves the launch of a custom provider', async () => {
    const previousConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = join(cwd, 'config');
    await mkdir(join(cwd, 'config', 'claude-omc'), { recursive: true });
    await writeFile(join(cwd, 'config', 'claude-omc', 'config.jsonc'), JSON.stringify({
      team: { customProviders: { mycli: { binary: 'bash', launchArgs: ['-c', 'true'] } } },
    }));
    vi.stubEnv('OMC_TEAM_CUSTOM_PROVIDERS', '1');
    await writeFailedTask();
    await setConfig({
      workers: [{
        name: WORKER,
        index: 1,
        role: 'executor',
        assigned_tasks: ['5'],
        launch_descriptor: { schema_version: 1, provider: 'mycli' as CustomProviderName, model: null, binary: 'bash', args: ['-c', 'true'] },
      }],
    });
    try {
      expect(await retry()).toMatchObject({ ok: true, taskId: '2', worker: WORKER });
      expect(steps).toEqual(['stop', 'config', 'recover']);
    } finally {
      restoreEnv('XDG_CONFIG_HOME', previousConfigHome);
      vi.unstubAllEnvs();
      registerCustomProviders(undefined, {});
    }
  });

  it('gives a checkpoint and one recovery to the retried task when it was claimed between the check and the stop', async () => {
    await writeFailedTask();
    vi.mocked(stopWorkerProvider).mockImplementationOnce(async () => {
      steps.push('stop');
      await writeTask('2', 'in_progress', { claim: { owner: WORKER, token: 't', leased_until: AT } });
      return { ok: true };
    });

    expect(await retry()).toEqual({
      ok: false,
      error: 'task_not_failed',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER, status: 'in_progress' },
    });
    expect(vi.mocked(ensureRuntimeCheckpoints)).toHaveBeenCalledWith(TEAM, WORKER, cwd, 'worker_stopped');
    expect(vi.mocked(recoverDeadWorkerV2)).toHaveBeenCalledTimes(1);
    expect(steps).toEqual(['stop', 'recover']);
  });

  it('refuses a retry while another retry of the team holds the retry lock, and stops nothing', async () => {
    await writeFailedTask();

    const result = await withProcessIdentityFileLock(taskRetryLockPath(cwd, TEAM), () => retry());
    expect(result).toMatchObject({ ok: false, error: 'team_mutation_busy' });
    expect(steps).toEqual([]);
    expect(readStatus('2')).toBe('failed');
  });

  it('releases the retry lock when the retry ends, also when it refuses', async () => {
    await writeFailedTask();

    expect(await retry({ model: 'bad model' })).toMatchObject({ ok: false, error: 'invalid_model' });
    expect(existsSync(taskRetryLockPath(cwd, TEAM))).toBe(false);
  });

  it('refuses a task without an owner when no worker is named, and names the missing worker', async () => {
    await writeFailedTask({ owner: undefined });

    expect(await retry()).toEqual({
      ok: false,
      error: 'worker_required',
      context: { team: TEAM, task: '2', command: 'retry' },
    });
    expect(steps).toEqual([]);
    expect(teamCommandErrorText('worker_required', { task: '2' })).toBe('Task 2 has no worker. Pass --worker <name>.');
  });

  it('answers team_not_found for a misspelled team before the lock, and creates no directory for it', async () => {
    const typo = 'task-retry-tem';

    expect(await retryTeamTask({ teamName: typo, cwd, taskId: '2' })).toEqual({
      ok: false,
      error: 'team_not_found',
      context: { team: typo, task: '2', command: 'retry' },
    });
    expect(steps).toEqual([]);
    expect(existsSync(dirname(taskRetryLockPath(cwd, typo)))).toBe(false);
  });

  it('answers task_not_found for a task number outside the task id pattern', async () => {
    expect(await retryTeamTask({ teamName: TEAM, cwd, taskId: 'abc' })).toMatchObject({
      ok: false,
      error: 'task_not_found',
      context: { task: 'abc' },
    });
    expect(steps).toEqual([]);
  });

  it('lists only the failures since the last override in a refusal for the failure limit', async () => {
    await writeFailedTask({
      failure_record: { count: 3, total: 4, failures: [failure('a'), failure('b'), failure('c'), failure('d')], retries: [] },
    });

    expect(await retry()).toMatchObject({
      ok: false,
      error: 'task_blocked_after_failures',
      context: { task: '2', count: 3, failures: ['b', 'c', 'd'] },
    });
    expect(steps).toEqual([]);
  });

  it('answers team_asleep to a retry of a sleeping team before anything is stopped', async () => {
    await writeFailedTask();
    await setConfig({
      sleep: { phase: 'asleep', reason: 'user', owner: { pid: 1, process_started_at: AT }, requested_at: AT, updated_at: AT },
    });

    expect(await retry({ model: 'opus' })).toEqual({
      ok: false,
      error: 'team_asleep',
      context: { team: TEAM, task: '2', command: 'retry', worker: WORKER },
    });
    expect(steps).toEqual([]);
    expect(readStatus('2')).toBe('failed');
    expect(teamCommandErrorText('team_asleep', { team: TEAM })).toBe(
      `${TEAM} is asleep, so the task was not retried. Wake it with: omc team wake ${TEAM}`,
    );
  });

  it.each([
    ['task_release_failed:3', 'worker-2 is stopped, but its release is not finished: task_release_failed:3. Run the same command again.'],
    ['release_record_failed:worker-2', 'worker-2 is stopped, but its release is not finished: release_record_failed:worker-2. Run the same command again.'],
  ])('words the unfinished release %s as the release command does', (code, text) => {
    expect(teamCommandErrorText(code, { team: TEAM, worker: 'worker-2', command: 'release' })).toBe(text);
  });

  it('tells the user to run recover-worker when a worker is busy with another task', () => {
    expect(teamCommandErrorText('worker_busy', { team: TEAM, worker: WORKER, task: '5' })).toContain('recover-worker');
  });

  describe('recover-worker instruction by platform', () => {
    function onPlatform(platform: NodeJS.Platform, run: () => string): string {
      const spy = vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
      try {
        return run();
      } finally {
        spy.mockRestore();
      }
    }

    it('keeps the single bash command on Linux for a busy worker and a stopped worker that did not start', () => {
      expect(onPlatform('linux', () => teamCommandErrorText('worker_busy', { team: TEAM, worker: WORKER, task: '5' }))).toBe(
        `${WORKER} is working on task 5. Wait for it or pass --worker <name>. If ${WORKER} is stopped, run: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"${WORKER}"}' --json`,
      );
      expect(onPlatform('linux', () => teamCommandErrorText('worker_stopped_with_task', { team: TEAM, worker: WORKER, task: '5', code: 'spawn_failed' }))).toBe(
        `${WORKER} is stopped and still owns task 5, but it did not start again: spawn_failed. Run: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"${WORKER}"}' --json`,
      );
    });

    it('gives the bash and the PowerShell command on win32, each named by its shell', () => {
      expect(onPlatform('win32', () => teamCommandErrorText('worker_busy', { team: TEAM, worker: WORKER, task: '5' }))).toBe(
        `${WORKER} is working on task 5. Wait for it or pass --worker <name>. If ${WORKER} is stopped, run in bash: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"${WORKER}"}' --json; `
          + `in PowerShell: [Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"${TEAM}","worker":"${WORKER}"}' | omc team api recover-worker --input - --json`,
      );
      expect(onPlatform('win32', () => teamCommandErrorText('worker_stopped_with_task', { team: TEAM, worker: WORKER, task: '5', code: 'spawn_failed' }))).toBe(
        `${WORKER} is stopped and still owns task 5, but it did not start again: spawn_failed. Run in bash: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"${WORKER}"}' --json; `
          + `in PowerShell: [Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"${TEAM}","worker":"${WORKER}"}' | omc team api recover-worker --input - --json`,
      );
    });

    it('escapes an apostrophe in the worker name for each shell', () => {
      const worker = "O'Brien";
      expect(onPlatform('linux', () => teamCommandErrorText('worker_busy', { team: TEAM, worker, task: '5' }))).toBe(
        `${worker} is working on task 5. Wait for it or pass --worker <name>. If ${worker} is stopped, run: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"O'\\''Brien"}' --json`,
      );
      expect(onPlatform('win32', () => teamCommandErrorText('worker_busy', { team: TEAM, worker, task: '5' }))).toBe(
        `${worker} is working on task 5. Wait for it or pass --worker <name>. If ${worker} is stopped, run in bash: `
          + `omc team api recover-worker --input '{"team_name":"${TEAM}","worker":"O'\\''Brien"}' --json; `
          + `in PowerShell: [Console]::InputEncoding=\$OutputEncoding=[System.Text.UTF8Encoding]::new($false); '{"team_name":"${TEAM}","worker":"O''Brien"}' | omc team api recover-worker --input - --json`,
      );
    });
  });

  it('says that the reasoning effort cannot change on a retry over ACP, and stops nothing', async () => {
    await writeFailedTask();
    await setConfig({
      workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: ['5'], launch_descriptor: ACP_DESCRIPTOR }],
    });

    const result = await retry({ reasoningEffort: 'high' });
    expect(result).toMatchObject({ ok: false, error: 'effort_unsupported', context: { worker: WORKER, provider: 'codex' } });
    if (result.ok) throw new Error('expected a refusal');
    expect(teamCommandErrorText(result.error, result.context)).toBe(
      'Reasoning effort cannot be changed on a retry over ACP. Retry without an effort.',
    );
    expect(steps).toEqual([]);
    expect(readStatus('2')).toBe('failed');
  });

  it('keeps the provider text for an effort refused without a reason', () => {
    expect(teamCommandErrorText('effort_unsupported', { provider: 'codex' })).toBe('codex takes no reasoning effort from OMC.');
  });
});
