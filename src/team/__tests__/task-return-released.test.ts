import { describe, expect, it } from 'vitest';

import { claimTask, returnTasksOfReleasedWorker } from '../state/tasks.js';
import type { ReturnTasksOfReleasedWorkerDeps } from '../state/tasks.js';
import type { TeamTaskStatus } from '../contracts.js';
import type { TeamTask, TeamTaskV2 } from '../types.js';

const teamName = 'release-team';
const released = 'worker-1';

function task(id: string, status: TeamTaskStatus, owner: string | undefined, extra: Record<string, unknown> = {}): TeamTaskV2 {
  return {
    id,
    subject: `Task ${id}`,
    description: 'description',
    status,
    owner,
    version: 3,
    created_at: '2026-01-01T00:00:00.000Z',
    ...(status === 'in_progress' && owner
      ? { claim: { owner, token: `token-${id}`, leased_until: '2099-01-01T00:00:00.000Z' } }
      : {}),
    ...extra,
  } as TeamTaskV2;
}

interface FakeOptions {
  failLockFor?: string;
  reassignUnderLock?: Record<string, string>;
}

/** In-memory task store; `store` holds the persisted JSON per task id and `writes` lists every write. */
function fakeDeps(initial: TeamTaskV2[], options: FakeOptions = {}) {
  const store = new Map<string, TeamTaskV2>(initial.map((item) => [item.id, structuredClone(item)]));
  const writes: string[] = [];
  const deps: ReturnTasksOfReleasedWorkerDeps = {
    teamName,
    cwd: '/unused',
    listTasks: async () => [...store.values()] as TeamTask[],
    readTask: async (_team, id) => {
      const current = store.get(id);
      if (!current) return null;
      const reassigned = options.reassignUnderLock?.[id];
      return reassigned === undefined ? current : { ...current, owner: reassigned };
    },
    readTeamConfig: async () => ({ workers: [{ name: released }, { name: 'worker-2' }] }),
    withTaskClaimLock: async (_team, id, _cwd, fn) => (
      options.failLockFor === id ? { ok: false as const } : { ok: true as const, value: await fn() }
    ),
    normalizeTask: (value) => ({ ...value, version: value.version ?? 1 }) as TeamTaskV2,
    isTerminalTaskStatus: (status) => status === 'completed' || status === 'failed',
    taskFilePath: (_team, id) => id,
    writeAtomic: async (path, data) => {
      writes.push(path);
      store.set(path, JSON.parse(data) as TeamTaskV2);
    },
  };
  return { deps, store, writes };
}

describe('returnTasksOfReleasedWorker', () => {
  it('returns in_progress, pending and blocked tasks of the released worker and leaves the rest unchanged', async () => {
    const initial = [
      task('1', 'in_progress', released),
      task('2', 'pending', released),
      task('3', 'blocked', released),
      task('4', 'failed', released),
      task('5', 'completed', released),
      task('6', 'pending', 'worker-2'),
      task('7', 'in_progress', 'worker-2'),
    ];
    const { deps, store, writes } = fakeDeps(initial);

    expect(await returnTasksOfReleasedWorker(released, deps)).toEqual(['1', '2', '3']);

    expect(writes.sort()).toEqual(['1', '2', '3']);
    for (const id of ['4', '5', '6', '7']) {
      expect(store.get(id)).toEqual(initial.find((item) => item.id === id));
    }
  });

  it('clears owner, claim and recovery fields, bumps the version, and keeps blocked as blocked', async () => {
    const { deps, store } = fakeDeps([
      task('1', 'in_progress', released, {
        recovery_adoption: { recovery_id: 'r', request_id: 'q', continuation_sequence: 1, checkpoint_path: '/c', checkpoint_hash: 'h', replacement_worker: released, replacement_generation: 1, adopted_at: '2026-01-01T00:00:00.000Z' },
      }),
      task('2', 'blocked', released, { depends_on: ['1'] }),
    ]);

    await returnTasksOfReleasedWorker(released, deps);

    expect(store.get('1')).toMatchObject({ status: 'pending', version: 4 });
    expect(store.get('2')).toMatchObject({ status: 'blocked', version: 4, depends_on: ['1'] });
    for (const id of ['1', '2']) {
      const persisted = store.get(id) as Record<string, unknown>;
      expect(persisted).not.toHaveProperty('owner');
      expect(persisted).not.toHaveProperty('claim');
      expect(persisted).not.toHaveProperty('recovery_reservation');
      expect(persisted).not.toHaveProperty('recovery_adoption');
    }
  });

  it('keeps fields it does not know about, such as failure_record, unchanged', async () => {
    const { deps, store } = fakeDeps([task('1', 'in_progress', released, { failure_record: { attempts: 2, last_error: 'boom' } })]);

    await returnTasksOfReleasedWorker(released, deps);

    expect(store.get('1')).toMatchObject({ status: 'pending', failure_record: { attempts: 2, last_error: 'boom' } });
  });

  it('lets another worker claim a released blocked task once its dependency is completed', async () => {
    const { deps, store } = fakeDeps([
      task('1', 'completed', 'worker-2'),
      task('2', 'blocked', released, { depends_on: ['1'] }),
    ]);

    expect(await returnTasksOfReleasedWorker(released, deps)).toEqual(['2']);
    expect(store.get('2')).toMatchObject({ status: 'blocked', version: 4 });

    const claimed = await claimTask('2', 'worker-2', null, deps);
    expect(claimed).toMatchObject({ ok: true, task: { status: 'in_progress', owner: 'worker-2' } });
  });

  it('skips a task that is reassigned between listing and locking', async () => {
    const { deps, store, writes } = fakeDeps([task('1', 'pending', released)], { reassignUnderLock: { '1': 'worker-2' } });

    expect(await returnTasksOfReleasedWorker(released, deps)).toEqual([]);
    expect(writes).toEqual([]);
    expect(store.get('1')).toMatchObject({ status: 'pending', owner: released });
  });

  it('returns an empty list and writes nothing when the worker owns no returnable task', async () => {
    const { deps, writes } = fakeDeps([task('1', 'completed', released), task('2', 'pending', undefined)]);

    expect(await returnTasksOfReleasedWorker(released, deps)).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('throws with the failing task id and the ids already returned when a claim lock cannot be taken', async () => {
    const { deps, store } = fakeDeps(
      [task('1', 'pending', released), task('2', 'in_progress', released), task('3', 'blocked', released)],
      { failLockFor: '2' },
    );

    await expect(returnTasksOfReleasedWorker(released, deps)).rejects.toMatchObject({
      taskId: '2',
      returnedTaskIds: ['1'],
    });
    expect(store.get('1')).toMatchObject({ status: 'pending' });
    expect(store.get('3')).toMatchObject({ status: 'blocked', owner: released });
  });
});
