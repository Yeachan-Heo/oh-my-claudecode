import { describe, expect, it } from 'vitest';

import { claimTask, returnTasksOfReleasedWorker } from '../state/tasks.js';
import type { ReturnReleasedWorkerDeps } from '../state/tasks.js';
import type { TeamTaskV2 } from '../types.js';

const teamName = 'release-team';
const cwd = '/unused';
const releasedWorker = 'worker-1';
const otherWorker = 'worker-2';

function task(id: string, fields: Record<string, unknown>): TeamTaskV2 {
  return { id, subject: `Task ${id}`, description: 'task', status: 'pending', version: 1, created_at: '2026-01-01T00:00:00.000Z', ...fields } as TeamTaskV2;
}

function fiveTasks(): Record<string, TeamTaskV2> {
  const lease = { owner: releasedWorker, token: 'token-1', leased_until: '2099-01-01T00:00:00.000Z' };
  const failureRecord = {
    count: 2,
    total: 2,
    failures: [
      { at: '2026-01-01T00:00:00.000Z', worker: releasedWorker, reason: 'tests red', source: 'worker' as const },
      { at: '2026-01-02T00:00:00.000Z', worker: releasedWorker, reason: 'tests red again', source: 'worker' as const },
    ],
    retries: [],
  };
  return {
    '1': task('1', { status: 'in_progress', owner: releasedWorker, version: 3, claim: lease }),
    '2': task('2', { status: 'pending', owner: releasedWorker, version: 1 }),
    '3': task('3', { status: 'blocked', owner: releasedWorker, version: 2, depends_on: ['4'] }),
    '4': task('4', { status: 'failed', owner: releasedWorker, version: 5, failure_record: failureRecord }),
    '5': task('5', { status: 'completed', owner: releasedWorker, version: 4 }),
    '6': task('6', { status: 'pending', owner: otherWorker, version: 1 }),
  };
}

function deps(tasks: Record<string, TeamTaskV2>): ReturnReleasedWorkerDeps & Parameters<typeof claimTask>[3] {
  return {
    teamName,
    cwd,
    readTeamConfig: async () => ({ workers: [{ name: releasedWorker }, { name: otherWorker }] }),
    readTask: async (_team, id) => (tasks[id] ? structuredClone(tasks[id]) : null),
    withTaskClaimLock: async (_team, _id, _cwd, fn) => ({ ok: true as const, value: await fn() }),
    normalizeTask: (value) => value as TeamTaskV2,
    isTerminalTaskStatus: (status) => status === 'completed' || status === 'failed',
    taskFilePath: (_team, id) => id,
    writeAtomic: async (path, data) => { tasks[path] = JSON.parse(data) as TeamTaskV2; },
    listTaskIds: async () => Object.keys(tasks).sort((a, b) => Number(a) - Number(b)),
  };
}

describe('returnTasksOfReleasedWorker', () => {
  it('returns the three open tasks of the released worker and leaves the rest as they were', async () => {
    const tasks = fiveTasks();
    const failedBefore = structuredClone(tasks['4']);
    const completedBefore = structuredClone(tasks['5']);
    const otherBefore = structuredClone(tasks['6']);

    expect(await returnTasksOfReleasedWorker(releasedWorker, deps(tasks))).toEqual({ ok: true, taskIds: ['1', '2', '3'] });

    expect(tasks['1']).toMatchObject({ status: 'pending', version: 4 });
    expect(tasks['1'].owner).toBeUndefined();
    expect(tasks['1'].claim).toBeUndefined();
    expect(tasks['2']).toMatchObject({ status: 'pending', version: 2 });
    expect(tasks['2'].owner).toBeUndefined();
    expect(tasks['3']).toMatchObject({ status: 'blocked', version: 3, depends_on: ['4'] });
    expect(tasks['3'].owner).toBeUndefined();
    expect(tasks['4']).toEqual(failedBefore);
    expect(tasks['5']).toEqual(completedBefore);
    expect(tasks['6']).toEqual(otherBefore);
  });

  it('finds nothing to return on a repeated run', async () => {
    const tasks = fiveTasks();
    await returnTasksOfReleasedWorker(releasedWorker, deps(tasks));
    expect(await returnTasksOfReleasedWorker(releasedWorker, deps(tasks))).toEqual({ ok: true, taskIds: [] });
  });

  it('keeps a returned blocked task waiting until its dependency completes, then another worker can claim it', async () => {
    const tasks = fiveTasks();
    await returnTasksOfReleasedWorker(releasedWorker, deps(tasks));
    const claimDeps = deps(tasks);

    expect(await claimTask('3', otherWorker, null, claimDeps)).toEqual({
      ok: false,
      error: 'blocked_dependency',
      dependencies: ['4'],
    });

    tasks['4'] = { ...tasks['4'], status: 'completed' };
    expect(await claimTask('3', otherWorker, null, claimDeps)).toMatchObject({ ok: true, task: { status: 'in_progress', owner: otherWorker } });
  });

  it('reports the task whose claim lock cannot be taken and stops there', async () => {
    const tasks = fiveTasks();
    const base = deps(tasks);
    const lockedDeps: ReturnReleasedWorkerDeps = {
      ...base,
      withTaskClaimLock: async (_team, id, _cwd, fn) => (id === '2' ? { ok: false as const } : { ok: true as const, value: await fn() }),
    };

    expect(await returnTasksOfReleasedWorker(releasedWorker, lockedDeps)).toEqual({ ok: false, taskId: '2' });
    expect(tasks['1']).toMatchObject({ status: 'pending', version: 4 });
    expect(tasks['2']).toMatchObject({ status: 'pending', owner: releasedWorker, version: 1 });
  });
});
