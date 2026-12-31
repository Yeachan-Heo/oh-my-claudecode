import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import { readTaskFailureRecord, recordTaskFailure, recordTaskInterruption } from '../state/task-failures.js';
import type { TeamTaskFailureRecord } from '../types.js';

const TEAM = 'task-failure-record-team';
const WORKER = 'worker-1';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
let nextTaskId = 1;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'omc-team-failure-record-'));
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

async function setupTeam(): Promise<void> {
  const dir = join(getOmcRoot(cwd), 'state', 'team', TEAM);
  await mkdir(join(dir, 'tasks'), { recursive: true });
  await writeFile(join(dir, 'config.json'), JSON.stringify({
    name: TEAM,
    task: 'failure record',
    agent_type: 'executor',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: WORKER, index: 1, role: 'executor', assigned_tasks: [] }],
    created_at: '2026-03-06T00:00:00.000Z',
    next_task_id: 2,
  }, null, 2));
}

async function createPendingTask(): Promise<string> {
  const id = String(nextTaskId++);
  const dir = join(getOmcRoot(cwd), 'state', 'team', TEAM, 'tasks');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `task-${id}.json`), JSON.stringify({
    id,
    subject: 'Failure record check',
    description: 'Exercise the task failure record',
    status: 'pending',
    owner: WORKER,
    created_at: new Date().toISOString(),
    version: 1,
  }, null, 2));
  return id;
}

async function claim(taskId: string): Promise<string> {
  const result = await executeTeamApiOperation('claim-task', {
    team_name: TEAM,
    task_id: taskId,
    worker: WORKER,
  }, cwd);
  if (!result.ok) throw new Error(`claim-task failed: ${JSON.stringify(result)}`);
  const data = result.data as { ok: boolean; claimToken?: string };
  expect(data.ok).toBe(true);
  return data.claimToken!;
}

async function fail(taskId: string, claimToken: string, error?: string): Promise<void> {
  const result = await executeTeamApiOperation('transition-task-status', {
    team_name: TEAM,
    task_id: taskId,
    from: 'in_progress',
    to: 'failed',
    claim_token: claimToken,
    ...(error === undefined ? {} : { error }),
  }, cwd);
  if (!result.ok) throw new Error(`transition-task-status failed: ${JSON.stringify(result)}`);
  expect((result.data as { ok: boolean }).ok).toBe(true);
}

async function readFailureRecord(taskId: string): Promise<TeamTaskFailureRecord | undefined> {
  const result = await executeTeamApiOperation('read-task', { team_name: TEAM, task_id: taskId }, cwd);
  if (!result.ok) throw new Error(`read-task failed: ${JSON.stringify(result)}`);
  return (result.data as { task: { failure_record?: TeamTaskFailureRecord } }).task.failure_record;
}

describe('task failure record written by transitionTaskStatus', () => {
  it('counts each failure of a task and keeps the reasons in order', async () => {
    const taskId = await createPendingTask();
    const firstToken = await claim(taskId);
    await fail(taskId, firstToken, 'tests red');
    const secondToken = await claim(taskId);
    await fail(taskId, secondToken, 'tests red');

    const record = await readFailureRecord(taskId);
    expect(record).toMatchObject({ count: 2, total: 2, retries: [] });
    expect(record?.failures.map(failure => failure.reason)).toEqual(['tests red', 'tests red']);
    expect(record?.failures.every(failure => failure.worker === WORKER && failure.source === 'worker')).toBe(true);
  });

  it('records "no reason given" when the failure carries no error text', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId));

    const record = await readFailureRecord(taskId);
    expect(record?.failures.map(failure => failure.reason)).toEqual(['no reason given']);
  });

  it('keeps the reason on one line and within 500 characters', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId), `${'a'.repeat(450)}\n${'b'.repeat(449)}`);

    const reason = (await readFailureRecord(taskId))?.failures[0]?.reason;
    expect(reason).toBe(`${'a'.repeat(450)} ${'b'.repeat(49)}`);
    expect(reason?.length).toBe(500);
  });

  it('keeps the failure count when a claim is released after one failure', async () => {
    const taskId = await createPendingTask();
    await fail(taskId, await claim(taskId), 'tests red');
    const claimToken = await claim(taskId);

    const released = await executeTeamApiOperation('release-task-claim', {
      team_name: TEAM,
      task_id: taskId,
      claim_token: claimToken,
      worker: WORKER,
    }, cwd);
    if (!released.ok) throw new Error(`release-task-claim failed: ${JSON.stringify(released)}`);
    expect((released.data as { ok: boolean }).ok).toBe(true);
    expect((await readFailureRecord(taskId))?.count).toBe(1);
  });
});

describe('task failure record helpers', () => {
  it('keeps the ten newest failures and counts all twelve', () => {
    let task: { failure_record?: unknown } = {};
    for (let index = 1; index <= 12; index += 1) {
      task = {
        failure_record: recordTaskFailure(task, {
          worker: WORKER,
          reason: `failure ${index}`,
          source: 'worker',
          at: new Date().toISOString(),
        }),
      };
    }

    const record = readTaskFailureRecord(task);
    expect(record.total).toBe(12);
    expect(record.count).toBe(12);
    expect(record.failures.map(failure => failure.reason)).toEqual(
      Array.from({ length: 10 }, (_, offset) => `failure ${offset + 3}`),
    );
  });

  it('takes the count from the failure list when the stored count is not a valid number', () => {
    const failure = { at: '2026-03-06T00:00:00.000Z', worker: WORKER, reason: 'tests red', source: 'worker' };
    const record = readTaskFailureRecord({
      failure_record: { count: 'x', total: 2, failures: [failure, failure], retries: [] },
    });
    expect(record.count).toBe(2);
  });

  it('counts a repeated interruption from the same recovery once', () => {
    const first = recordTaskInterruption({}, 'recovery-1');
    const second = recordTaskInterruption({ failure_record: first }, 'recovery-1');
    expect(second.interruptions?.count).toBe(1);
  });
});
