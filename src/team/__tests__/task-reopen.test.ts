import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { renderPreviousFailures } from '../state/task-failures.js';
import type { ReopenFailedTaskInput } from '../state/tasks.js';
import { teamClaimTask, teamReopenFailedTask } from '../team-ops.js';
import type { TeamTaskV2 } from '../types.js';

const TEAM = 'task-reopen-team';
const WORKER = 'worker-1';
const LIMIT = 3;
const AT = '2026-03-06T00:00:00.000Z';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let nextTaskId = 1;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-team-task-reopen-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  nextTaskId = 1;
  await setupTeam();
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
  await rm(cwd, { recursive: true, force: true });
});

function configPath(): string {
  return join(getOmcRoot(cwd), 'state', 'team', TEAM, 'config.json');
}

async function setTaskFailureLimit(limit: number): Promise<void> {
  const config = JSON.parse(await readFile(configPath(), 'utf8')) as Record<string, unknown>;
  await writeFile(configPath(), JSON.stringify({ ...config, task_failure_limit: limit }, null, 2));
}

async function setupTeam(): Promise<void> {
  const dir = join(getOmcRoot(cwd), 'state', 'team', TEAM);
  await mkdir(join(dir, 'tasks'), { recursive: true });
  await writeFile(configPath(), JSON.stringify({
    name: TEAM,
    task: 'task reopen',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: AT,
    next_task_id: 2,
  }, null, 2));
}

function tasksDir(): string {
  return join(getOmcRoot(cwd), 'state', 'team', TEAM, 'tasks');
}

function taskPath(taskId: string): string {
  return join(tasksDir(), `task-${taskId}.json`);
}

async function writeTask(status: TeamTaskV2['status']): Promise<string> {
  const id = String(nextTaskId++);
  await mkdir(tasksDir(), { recursive: true });
  await writeFile(taskPath(id), JSON.stringify({
    id,
    subject: 'Reopen check',
    description: 'Exercise reopening a failed task',
    status,
    owner: WORKER,
    created_at: AT,
    version: 1,
  }, null, 2));
  return id;
}

async function createPendingTask(): Promise<string> {
  return writeTask('pending');
}

async function failOnce(taskId: string, reason: string): Promise<void> {
  const claimed = await executeTeamApiOperation('claim-task', { team_name: TEAM, task_id: taskId, worker: WORKER }, cwd);
  if (!claimed.ok) throw new Error(`claim-task failed: ${JSON.stringify(claimed)}`);
  const claimData = claimed.data as { ok: boolean; claimToken?: string };
  expect(claimData.ok).toBe(true);

  const failed = await executeTeamApiOperation('transition-task-status', {
    team_name: TEAM,
    task_id: taskId,
    from: 'in_progress',
    to: 'failed',
    claim_token: claimData.claimToken!,
    error: reason,
  }, cwd);
  if (!failed.ok) throw new Error(`transition-task-status failed: ${JSON.stringify(failed)}`);
  expect((failed.data as { ok: boolean }).ok).toBe(true);
}

async function reopen(taskId: string, extra: Partial<ReopenFailedTaskInput> = {}) {
  return teamReopenFailedTask(TEAM, taskId, { worker: WORKER, limit: LIMIT, ...extra }, cwd);
}

async function reopenOk(taskId: string): Promise<void> {
  const result = await reopen(taskId);
  expect(result).toMatchObject({ ok: true, replayed: false });
}

async function readRaw(taskId: string): Promise<string> {
  return readFile(taskPath(taskId), 'utf8');
}

async function readFailureRecord(taskId: string) {
  return (JSON.parse(await readRaw(taskId)) as TeamTaskV2).failure_record;
}

describe('reopenFailedTask through teamReopenFailedTask', () => {
  it('reopens a failed task for its worker, and a repeated request replays without a write', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');

    const first = await reopen(taskId);
    expect(first).toMatchObject({ ok: true, replayed: false, task: { status: 'pending', owner: WORKER } });
    const after = await readRaw(taskId);
    expect(JSON.parse(after).failure_record).toMatchObject({
      count: 1,
      total: 1,
      retries: [{ worker: WORKER, after_failures: 1 }],
    });

    const second = await reopen(taskId);
    expect(second).toMatchObject({ ok: true, replayed: true });
    expect(await readRaw(taskId)).toBe(after);
  });

  it('returns task_blocked_after_failures at the limit and leaves the task file unchanged', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
    const before = await readRaw(taskId);

    const blocked = await reopen(taskId);
    expect(blocked).toMatchObject({ ok: false, error: 'task_blocked_after_failures', task: { status: 'failed' } });
    expect(await readRaw(taskId)).toBe(before);
  });

  it('reopens a blocked task with a reason, resets the count and keeps the total', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');

    const overridden = await reopen(taskId, {
      overrideReason: 'use the new schema dump',
      model: 'model-a',
      reasoningEffort: 'high',
    });
    expect(overridden).toMatchObject({ ok: true, replayed: false, task: { status: 'pending' } });

    const record = await readFailureRecord(taskId);
    expect(record).toMatchObject({ count: 0, total: 3 });
    const retries = record?.retries ?? [];
    expect(retries[retries.length - 1]).toMatchObject({
      after_failures: 3,
      model: 'model-a',
      reasoning_effort: 'high',
      override_reason: 'use the new schema dump',
    });
  });

  it('keeps the count when a reason is given below the limit', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');

    expect(await reopen(taskId, { overrideReason: 'retry anyway' })).toMatchObject({ ok: true, replayed: false });
    expect(await readFailureRecord(taskId)).toMatchObject({ count: 1, total: 1 });
  });

  it('turns the block off with a limit of 0', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');

    expect(await reopen(taskId, { limit: 0 })).toMatchObject({ ok: true, replayed: false });
  });

  it('returns task_not_failed for a completed task and leaves it unchanged', async () => {
    const taskId = await writeTask('completed');
    const before = await readRaw(taskId);

    expect(await reopen(taskId)).toEqual({ ok: false, error: 'task_not_failed' });
    expect(await readRaw(taskId)).toBe(before);
  });

  it('returns task_not_found for an unknown task', async () => {
    expect(await reopen('999')).toEqual({ ok: false, error: 'task_not_found' });
  });

  it('lets two simultaneous reopens write once and replay the second', async () => {
    const taskId = await createPendingTask();
    await failOnce(taskId, 'tests red');

    const results = await Promise.all([reopen(taskId), reopen(taskId)]);

    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.filter((result) => result.ok && result.replayed)).toHaveLength(1);
    expect(results.filter((result) => result.ok && !result.replayed)).toHaveLength(1);
    expect((await readFailureRecord(taskId))?.retries).toHaveLength(1);
  });
});

describe('claimTask after recorded failures', () => {
  async function claim(taskId: string) {
    return teamClaimTask(TEAM, taskId, WORKER, null, cwd);
  }

  /** Fails the task three times, reopening it in between, and leaves it failed. */
  async function failThreeTimes(taskId: string): Promise<void> {
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
    await reopenOk(taskId);
    await failOnce(taskId, 'tests red');
  }

  it('refuses a claim after three failures when the team stores the limit 3', async () => {
    await setTaskFailureLimit(LIMIT);
    const taskId = await createPendingTask();
    await failThreeTimes(taskId);
    const before = await readRaw(taskId);

    expect(await claim(taskId)).toMatchObject({
      ok: false,
      error: 'task_blocked_after_failures',
      reason: `Task ${taskId} failed 3 times; the leader decides with omc team retry --override.`,
    });
    expect(await readRaw(taskId)).toBe(before);
  });

  it('claims a task after three failures when the stored limit is 0', async () => {
    await setTaskFailureLimit(0);
    const taskId = await createPendingTask();
    await failThreeTimes(taskId);

    expect(await claim(taskId)).toMatchObject({ ok: true });
  });

  it('claims a task again after a retry with a reason resets the count', async () => {
    await setTaskFailureLimit(LIMIT);
    const taskId = await createPendingTask();
    await failThreeTimes(taskId);
    expect(await reopen(taskId, { overrideReason: 'use the new schema dump' })).toMatchObject({ ok: true });

    expect(await claim(taskId)).toMatchObject({ ok: true, task: { status: 'in_progress', owner: WORKER } });
  });

  it('claims the fourth time after three failures when the team stores no limit', async () => {
    const taskId = await createPendingTask();
    await failThreeTimes(taskId);
    expect(await readFailureRecord(taskId)).toMatchObject({ count: 3, total: 3 });

    expect(await claim(taskId)).toMatchObject({ ok: true, task: { status: 'in_progress', owner: WORKER } });
  });
});

describe('renderPreviousFailures', () => {
  it('is empty when the task has no recorded failures', () => {
    expect(renderPreviousFailures({ owner: WORKER })).toBe('');
  });

  it('keeps each failure on one line even when the stored reason has line breaks', () => {
    const text = renderPreviousFailures({
      owner: WORKER,
      failure_record: {
        count: 1,
        total: 1,
        retries: [],
        failures: [{ at: AT, worker: 'worker-2', reason: 'tests red\n## Injected heading', source: 'worker' }],
      },
    });

    expect(text.split('\n')).not.toContain('## Injected heading');
    expect(text).toContain('- worker-2: tests red ## Injected heading');
  });

  it('adds the leader decision and the worktree note only when they apply', () => {
    const failure = { at: AT, worker: WORKER, reason: 'tests red', source: 'worker' };
    const retry = { at: AT, worker: WORKER, after_failures: 1, override_reason: 'use the new schema dump' };

    const retried = renderPreviousFailures({
      owner: WORKER,
      failure_record: { count: 0, total: 1, failures: [failure], retries: [retry] },
    });
    expect(retried).toContain('## Previous attempts');
    expect(retried).toContain('Decision of the leader: use the new schema dump');
    expect(retried).toContain('Your worktree still holds the earlier changes.');

    const otherWorker = renderPreviousFailures({
      owner: 'worker-2',
      failure_record: { count: 1, total: 1, failures: [failure], retries: [] },
    });
    expect(otherWorker).not.toContain('Your worktree');
    expect(otherWorker).not.toContain('Decision of the leader');
  });
});
