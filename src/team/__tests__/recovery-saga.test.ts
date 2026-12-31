import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runRecoverySaga, type RecoverySagaDependencies, type RecoverySagaInput } from '../recovery-saga.js';
import { readRecoveryOutcome, reserveRecoveryRequest, writeRecoveryPhase } from '../recovery-request-store.js';
import type { TeamTask } from '../types.js';

let cwd: string;
let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
const TEAM_INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const input: RecoverySagaInput = {
  requestId: 'request-a',
  recoveryId: 'recovery-a',
  teamName: 'team-a',
  workerName: 'worker-1',
  replacementGeneration: 2,
  adoptionToken: 'secret-token',
  originalPaneId: '%old-worker-pane',
};
const task = {
  id: '1',
  subject: 'Continue safely',
  description: 'Resume from checkpoint',
  status: 'in_progress',
  owner: 'worker-1',
  version: 3,
} as TeamTask;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'omc-recovery-saga-'));
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
  process.env.HOME = cwd;
  process.env.USERPROFILE = cwd;
  delete process.env.OMC_STATE_DIR;
  reserveRecoveryRequest(cwd, input.requestId, { operation: 'recover-worker', workspaceHash: 'a'.repeat(64),
    teamName: input.teamName, workerName: input.workerName, instanceId: TEAM_INSTANCE_ID }, input.recoveryId);
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
  rmSync(cwd, { recursive: true, force: true });
});

function dependencies(order: string[], overrides: Partial<RecoverySagaDependencies> = {}): RecoverySagaDependencies {
  return {
    cwd,
    getLiveness: async () => { order.push('liveness'); return 'dead'; },
    listOwnedInProgressTasks: async () => { order.push('list'); return [task]; },
    validateCheckpoint: async () => { order.push('validate'); return { ok: true, sequence: 4 }; },
    requeue: async () => { order.push('requeue'); return { ok: true, sequence: 4 }; },
    releaseReservation: async () => { order.push('release'); return true; },
    spawnGatedPane: async () => { order.push('spawn'); return { ok: true, paneId: '%9', paneAttemptId: 'attempt-a', committed: false }; },
    persistActive: async () => { order.push('persist'); return { stateRevision: 8, manifestSync: 'synced' }; },
    activatePane: async () => { order.push('activate'); return { ok: true }; },
    adoptAll: async () => {
      order.push('adopt');
      return { ok: true, continuations: [{ taskId: '1', taskVersion: 1, sequence: 4, payload: { cursor: 10 }, claimToken: 'new-claim' }] };
    },
    repairServices: async () => { order.push('repair'); return 'synced'; },
    writeRun: async (_sagaInput, _attempt, continuations) => {
      order.push(`run:${continuations[0]?.claimToken ?? 'idle'}`);
    },
    killAttemptPane: async () => { order.push('kill'); },
    ...overrides,
  };
}

describe('recovery saga ordering and rollback contract', () => {
  it('commits replacement identity, adopts every continuation, repairs services, then permits provider execution', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order));

    expect(result).toMatchObject({
      outcome: 'recovered',
      committed: true,
      oldPaneId: '%old-worker-pane',
      newPaneId: '%9',
      activation: 'active',
      requeuedTaskIds: ['1'],
    });
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'persist', 'activate', 'adopt', 'repair', 'run:new-claim']);
  });

  it('kills only the uncommitted pane attempt when config persistence fails', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      persistActive: async () => { order.push('persist'); throw new Error('disk full'); },
    }));

    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'config_commit_failed' });
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'persist', 'kill']);
  });

  it('does not activate or run the provider when the committed manifest projection is unverified', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      persistActive: async () => { order.push('persist'); return { stateRevision: 8, manifestSync: 'repair_required' }; },
    }));

    expect(result).toMatchObject({ outcome: 'commit_unknown', error: 'config_commit_failed' });
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'persist']);
  });

  it('resumes a committed pane without repeating config persistence or rollback killing', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      spawnGatedPane: async () => { order.push('spawn'); return { ok: true, paneId: '%9', paneAttemptId: 'attempt-a', committed: true, stateRevision: 8, manifestSync: 'synced' }; },
      persistActive: async () => { order.push('persist'); throw new Error('must not persist committed pane'); },
    }));

    expect(result).toMatchObject({ outcome: 'recovered', committed: true, oldPaneId: '%old-worker-pane', newPaneId: '%9' });
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'activate', 'adopt', 'repair', 'run:new-claim']);
    expect(order).not.toContain('kill');
  });

  it('surfaces provider startup rejection after commit without repeating persistence or killing the replacement', async () => {
    const order: string[] = [];
    await expect(runRecoverySaga(input, dependencies(order, {
      spawnGatedPane: async () => {
        order.push('spawn');
        return { ok: true, paneId: '%9', paneAttemptId: 'attempt-a', committed: true, stateRevision: 8, manifestSync: 'synced' };
      },
      persistActive: async () => { order.push('persist'); throw new Error('must not persist committed pane'); },
      writeRun: async () => { order.push('run'); throw new Error('startup_evidence_missing'); },
    }))).rejects.toThrow('startup_evidence_missing');
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'activate', 'adopt', 'repair', 'run']);
    expect(order).not.toContain('persist');
    expect(order).not.toContain('kill');
  });

  it('does not kill a committed replacement or start its provider when adoption is incomplete', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      adoptAll: async () => { order.push('adopt'); return { ok: false, error: 'worker_activation_failed' }; },
    }));

    expect(result).toMatchObject({ outcome: 'commit_unknown', committed: false, error: 'worker_activation_failed' });
    expect(order).toEqual(['liveness', 'list', 'validate', 'requeue', 'spawn', 'persist', 'activate', 'adopt']);
    expect(order).not.toContain('kill');
  });

  it('uses the neutral startup branch for an idle dead worker without checkpoint or adoption', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      listOwnedInProgressTasks: async () => { order.push('list'); return []; },
    }));

    expect(result).toMatchObject({
      outcome: 'recovered',
      oldPaneId: '%old-worker-pane',
      newPaneId: '%9',
      requeuedTaskIds: [],
      continuationSequenceByTask: {},
    });
    expect(order).toEqual(['liveness', 'list', 'spawn', 'persist', 'activate', 'repair', 'run:idle']);
  });

  it('never treats unknown pane liveness as a dead worker', async () => {
    const order: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      getLiveness: async () => { order.push('liveness'); return 'unknown'; },
    }));

    expect(result).toMatchObject({ outcome: 'failed', error: 'worker_liveness_unknown' });
    expect(order).toEqual(['liveness']);
  });

  it('keeps a partial reservation release transient and settles it on retry', async () => {
    const task2 = { ...task, id: '2', subject: 'Continue second task' } as TeamTask;
    const reservations = new Set<string>();
    const released: string[] = [];
    let failSecondRelease = true;
    const deps = dependencies([], {
      listOwnedInProgressTasks: async () => [task, task2],
      validateCheckpoint: async (_teamName, candidate) => ({ ok: true, sequence: Number(candidate.id) + 3 }),
      requeue: async (_sagaInput, taskId) => {
        reservations.add(taskId);
        return { ok: true, sequence: Number(taskId) + 3 };
      },
      spawnGatedPane: async () => ({ ok: false, error: 'worker_binary_attestation_failed' }),
      releaseReservation: async (_sagaInput, taskId) => {
        if (taskId === '2' && failSecondRelease) {
          failSecondRelease = false;
          return false;
        }
        reservations.delete(taskId);
        released.push(taskId);
        return true;
      },
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({
      outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete',
    });
    expect(reservations).toEqual(new Set(['2']));
    expect(released).toEqual(['1']);
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({
      kind: 'phase', phase: 'requeued', continuation: 'reserved',
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({
      outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed',
    });
    expect(reservations).toEqual(new Set());
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({
      kind: 'phase', phase: 'reserved', continuation: 'none',
    });
  });

  it('routes a refusal discovered during inventory into cleanup-only settlement before checkpoint validation', async () => {
    let refusalChecks = 0;
    let cleanupOnly = false;
    let released = 0;
    let validated = 0;
    const result = await runRecoverySaga(input, dependencies([], {
      refuseBeforeReservation: async () => (++refusalChecks === 1 ? null : 'refused_resources_held'),
      listOwnedInProgressTasks: async () => [task],
      validateCheckpoint: async () => { validated += 1; return { ok: false, error: 'recovery_checkpoint_missing' }; },
      spawnGatedPane: async (_input, options) => {
        cleanupOnly = options?.cleanupOnly === true;
        return { ok: false, error: 'worker_binary_attestation_failed' };
      },
      releaseReservation: async () => { released += 1; return true; },
    }));
    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
    expect(refusalChecks).toBe(2);
    expect(cleanupOnly).toBe(true);
    expect(validated).toBe(0);
    expect(released).toBeGreaterThan(0);
  });

  it('keeps recovery transient when claim signatures churn through every settlement pass, then settles on retry', async () => {
    let claimed: TeamTask = { ...task, id: '1', version: 3, status: 'in_progress', owner: 'worker-1', claim: { owner: 'worker-1', token: 'token-0', leased_until: '2099-01-01T00:00:00.000Z' } } as TeamTask;
    let churn = true;
    let releases = 0;
    const deps = dependencies([], {
      listOwnedInProgressTasks: async () => claimed.status === 'in_progress' ? [claimed] : [],
      validateCheckpoint: async () => ({ ok: true, sequence: 4 }),
      requeue: async () => ({ ok: true, sequence: 4 }),
      spawnGatedPane: async () => ({ ok: false, error: 'worker_binary_attestation_failed' }),
      releaseReservation: async () => {
        releases += 1;
        if (churn) {
          claimed = { ...claimed, version: (claimed.version ?? 1) + 1, claim: { ...claimed.claim!, token: `token-${releases}` } } as TeamTask;
        } else {
          claimed = { ...claimed, status: 'pending', owner: undefined, claim: undefined, version: (claimed.version ?? 1) + 1 } as TeamTask;
        }
        return true;
      },
    });
    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({
      outcome: 'failed', committed: false, error: 'worker_cleanup_incomplete',
    });
    expect(releases).toBe(3);
    expect(claimed.status).toBe('in_progress');
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({
      kind: 'phase', phase: 'requeued', continuation: 'reserved',
    });

    churn = false;
    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({
      outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed',
    });
    expect(releases).toBe(4);
    expect(claimed.status).toBe('pending');
  });

  it('re-releases a same-id claim reacquired after the first release before finalizing refusal', async () => {
    let claimed: TeamTask = { ...task, id: '1', version: 3, status: 'in_progress', owner: 'worker-1', claim: { owner: 'worker-1', token: 'first-token', leased_until: '2099-01-01T00:00:00.000Z' } } as TeamTask;
    let releases = 0;
    const result = await runRecoverySaga(input, dependencies([], {
      listOwnedInProgressTasks: async () => claimed.status === 'in_progress' ? [claimed] : [],
      validateCheckpoint: async () => ({ ok: true, sequence: 4 }),
      requeue: async () => ({ ok: true, sequence: 4 }),
      spawnGatedPane: async () => ({ ok: false, error: 'worker_binary_attestation_failed' }),
      releaseReservation: async () => {
        releases += 1;
        if (releases === 1) {
          claimed = { ...claimed, version: 5, claim: { owner: 'worker-1', token: 'retry-token', leased_until: '2099-01-01T00:00:00.000Z' } } as TeamTask;
        } else {
          claimed = { ...claimed, status: 'pending', owner: undefined, claim: undefined, version: 6 } as TeamTask;
        }
        return true;
      },
    }));
    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
    expect(releases).toBe(2);
  });

  it('clears a stale reserved continuation before returning a pre-reservation refusal', async () => {
    writeRecoveryPhase(cwd, {
      schema_version: 1, kind: 'phase', request_id: input.requestId, recovery_id: input.recoveryId,
      team_name: input.teamName, worker_name: input.workerName, phase: 'requeued', continuation: 'reserved',
      adoption: 'not_started', services: 'not_started', manifest: 'not_started', updated_at: new Date().toISOString(),
    });
    const result = await runRecoverySaga(input, dependencies([], {
      refuseBeforeReservation: async () => 'worker_binary_attestation_failed',
      listOwnedInProgressTasks: async () => { throw new Error('must not list tasks after refusal'); },
    }));
    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'worker_binary_attestation_failed' });
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({
      kind: 'phase', phase: 'reserved', continuation: 'none', adoption: 'not_started',
    });
  });

  it('replays the same recovery identity after a later task fails requeue', async () => {
    const order: string[] = [];
    const task2 = { ...task, id: '2', subject: 'Continue second task' } as TeamTask;
    let failSecond = true;
    const reserved = new Set<string>();
    const deps = dependencies(order, {
      listOwnedInProgressTasks: async () => [task, task2],
      validateCheckpoint: async (_teamName, candidate) => ({ ok: true, sequence: Number(candidate.id) + 3 }),
      requeue: async (_sagaInput, taskId) => {
        if (taskId === '2' && failSecond) {
          failSecond = false;
          return { ok: false, error: 'task_requeue_failed' };
        }
        reserved.add(taskId);
        return { ok: true, sequence: Number(taskId) + 3 };
      },
      adoptAll: async () => ({ ok: true, continuations: [
        { taskId: '1', taskVersion: 1, sequence: 4, payload: { cursor: 1 }, claimToken: 'claim-1' },
        { taskId: '2', taskVersion: 2, sequence: 5, payload: { cursor: 2 }, claimToken: 'claim-2' },
      ] }),
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({ outcome: 'failed', error: 'task_requeue_failed', reservationsWritten: true });
    expect(reserved).toEqual(new Set(['1']));
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({ kind: 'phase', recovery_id: input.recoveryId,
      phase: 'requeued', continuation: 'reserved' });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({
      outcome: 'recovered',
      oldPaneId: '%old-worker-pane',
      newPaneId: '%9',
      requeuedTaskIds: ['1', '2'],
    });
    expect(reserved).toEqual(new Set(['1', '2']));
  });

  it('reports reservationsWritten when spawnGatedPane fails after a task was requeued', async () => {
    const order: string[] = [];
    const deps = dependencies(order, {
      spawnGatedPane: async () => { order.push('spawn'); return { ok: false, error: 'launch_metadata_incomplete' }; },
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({ outcome: 'failed', error: 'launch_metadata_incomplete', reservationsWritten: true });
  });

  it('reports reservationsWritten when the spawned pane id is blank after a task was requeued', async () => {
    const order: string[] = [];
    const deps = dependencies(order, {
      spawnGatedPane: async () => { order.push('spawn'); return { ok: true, paneId: '   ', paneAttemptId: 'attempt-a', committed: false }; },
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({ outcome: 'failed', error: 'spawn_failed', reservationsWritten: true });
  });

  it('reports reservationsWritten when persistActive throws after a task was requeued', async () => {
    const order: string[] = [];
    const deps = dependencies(order, {
      persistActive: async () => { order.push('persist'); throw new Error('config write failed'); },
    });

    await expect(runRecoverySaga(input, deps)).resolves.toMatchObject({ outcome: 'failed', error: 'config_commit_failed', reservationsWritten: true });
    expect(order).toContain('kill');
  });

  it('keeps reservationsWritten absent when spawnGatedPane fails before any task was requeued', async () => {
    const order: string[] = [];
    const deps = dependencies(order, {
      listOwnedInProgressTasks: async () => [],
      spawnGatedPane: async () => { order.push('spawn'); return { ok: false, error: 'launch_metadata_incomplete' }; },
    });

    const result = await runRecoverySaga(input, deps);
    expect(result).toMatchObject({ outcome: 'failed', error: 'launch_metadata_incomplete' });
    expect(result).not.toHaveProperty('reservationsWritten');
  });

  it('releases the reserved task and ends with a final refusal when the pane refuses an unreadable decision record', async () => {
    const order: string[] = [];
    const released: string[] = [];
    const result = await runRecoverySaga(input, dependencies(order, {
      spawnGatedPane: async () => { order.push('spawn'); return { ok: false, error: 'invalid_persisted_state' }; },
      releaseReservation: async (_sagaInput, taskId) => { order.push('release'); released.push(taskId); return true; },
    }));

    expect(result).toMatchObject({ outcome: 'failed', committed: false, error: 'invalid_persisted_state' });
    expect(result).not.toHaveProperty('reservationsWritten');
    expect(released).toEqual(['1']);
    expect(order).not.toContain('persist');
    expect(readRecoveryOutcome(cwd, input.requestId)).toMatchObject({
      kind: 'phase', phase: 'reserved', continuation: 'none',
    });
  });
});
