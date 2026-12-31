import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    stateDir: process.env.OMC_STATE_DIR,
  };
  const root = mkdtempSync(pathJoin(osTmpdir(), 'omc-task-claim-renewal-import-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { getOmcRoot } from '../../lib/worktree-paths.js';
import { executeTeamApiOperation } from '../api-interop.js';
import {
  teamClaimTask,
  teamCreateTask,
  teamReleaseTaskClaim,
  teamRenewTaskClaim,
  teamTransitionTaskStatus,
} from '../team-ops.js';
import { renewTaskClaim } from '../state/tasks.js';
import type { TeamTask } from '../types.js';

const teamName = 'claim-renewal-team';
const timestamp = '2026-09-10T00:00:00.000Z';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

afterAll(() => {
  restoreEnv('HOME', environmentIsolation.previous.home);
  restoreEnv('USERPROFILE', environmentIsolation.previous.userProfile);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
});

function teamRoot(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName);
}

function taskPath(cwd: string, taskId: string): string {
  return join(teamRoot(cwd), 'tasks', `task-${taskId}.json`);
}

function task(
  id: string,
  status: TeamTask['status'] = 'pending',
  overrides: Partial<TeamTask> = {},
): TeamTask {
  return {
    id,
    subject: `Task ${id}`,
    description: `Description for ${id}`,
    status,
    created_at: timestamp,
    version: 1,
    ...overrides,
  };
}

async function writeTask(cwd: string, value: TeamTask): Promise<void> {
  const tasksDir = join(teamRoot(cwd), 'tasks');
  await mkdir(tasksDir, { recursive: true });
  await writeFile(join(tasksDir, `task-${value.id}.json`), JSON.stringify(value, null, 2), 'utf8');
}

async function writeTeamConfig(cwd: string): Promise<void> {
  await mkdir(teamRoot(cwd), { recursive: true });
  await writeFile(join(teamRoot(cwd), 'config.json'), JSON.stringify({
    name: teamName,
    task: 'claim renewal',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: timestamp,
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
  }, null, 2), 'utf8');
}

describe('teamRenewTaskClaim', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-claim-renewal-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('extends the lease of a live claim so a long task can still complete', async () => {
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'runs longer than the lease', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const originalLease = Date.parse(claimed.task.claim!.leased_until);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // one minute before the original lease dies: renew extends the window
      vi.setSystemTime(originalLease - 60_000);
      const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
      expect(renewed.ok).toBe(true);
      if (renewed.ok) {
        const renewedLease = Date.parse(renewed.task.claim!.leased_until);
        expect(renewedLease).toBeGreaterThan(originalLease);
        // completion after the original 15-minute deadline now succeeds
        vi.setSystemTime(originalLease + 60_000);
        const completed = await teamTransitionTaskStatus(teamName, 'task-1', 'in_progress', 'completed', claimed.claimToken, cwd);
        expect(completed).toEqual({ ok: true, task: expect.objectContaining({ status: 'completed' }) });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves the task version and persists the new lease under the claim lock', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      version: 7,
      claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(Date.now() + 60_000).toISOString() },
    }));
    const renewed = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
    expect(renewed.ok).toBe(true);
    if (renewed.ok) {
      expect(renewed.task.version).toBe(7);
      const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
      expect(onDisk.version).toBe(7);
      expect(Date.parse((onDisk.claim as { leased_until: string }).leased_until))
        .toBeGreaterThan(Date.now() + 14 * 60_000);
    }
  });

  it.each([
    ['expired lease', '2000-01-01T00:00:00.000Z', 'token-1', 'worker-1', 'lease_expired'],
    ['wrong token', '2099-01-01T00:00:00.000Z', 'wrong-token', 'worker-1', 'claim_conflict'],
    ['wrong worker', '2099-01-01T00:00:00.000Z', 'token-1', 'worker-2', 'claim_conflict'],
  ] as const)('rejects renewal for %s without rewriting the task', async (_label, leasedUntil, claimToken, worker, expectedError) => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: leasedUntil },
    }));
    const before = await readFile(taskPath(cwd, '1'), 'utf8');

    const result = await teamRenewTaskClaim(teamName, 'task-1', claimToken, worker, cwd);
    expect(result).toEqual({ ok: false, error: expectedError });
    expect(await readFile(taskPath(cwd, '1'), 'utf8')).toBe(before);
  });

  it('rejects renewal once a recovery reservation exists', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: '2099-01-01T00:00:00.000Z' },
      recovery_reservation: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 1,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adoption_token_hash: 'adoption-hash',
        reserved_at: timestamp,
      },
    }));
    const result = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'claim_conflict' });
  });

  it('rejects renewal for tasks that are not in progress', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'pending'));
    const result = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'invalid_transition' });
  });

  it('rejects renewal for terminal tasks even with a stale claim attached', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'completed', {
      owner: 'worker-1',
      completed_at: timestamp,
      claim: { owner: 'worker-1', token: 'token-1', leased_until: '2099-01-01T00:00:00.000Z' },
    }));
    const result = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'already_terminal' });
  });

  it('preserves version-bound checkpoints across renewals', async () => {
    // Regression test for the P1 issue: renewal must not invalidate version-bound recovery checkpoints.
    // When a checkpoint is published at version V and renewal does not bump the version,
    // the checkpoint remains valid for recovery if the worker crashes before publishing a new checkpoint.
    await writeTeamConfig(cwd);
    // Create a task in-progress with an initial version (simulating a claimed task)
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      version: 5,
      claim: { owner: 'worker-1', token: 'token-1', leased_until: new Date(Date.now() + 60_000).toISOString() },
    }));

    // Renew the claim multiple times - version must stay the same
    // This simulates the worker extending the lease for a long-running task
    for (let i = 0; i < 3; i++) {
      const renewed = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
      expect(renewed.ok).toBe(true);
      if (renewed.ok) {
        // Version must remain unchanged after renewal
        expect(renewed.task.version).toBe(5);
        const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
        expect(onDisk.version).toBe(5);
      }
    }
  });

  it('allows renewal after a recovered task is released and reclaimed normally', async () => {
    // A task recovered via recovery adoption keeps recovery_adoption metadata on disk.
    // Once the adopted claim is released and an ordinary claim succeeds, the new claim
    // is a plain lease and must be renewable; the stale adoption record must not
    // reject the new claimant's valid token (recovery-reservation-claim sequence).
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      version: 3,
      claim: { owner: 'worker-2', token: 'token-2', leased_until: new Date(Date.now() + 60_000).toISOString() },
      recovery_adoption: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 4,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adopted_at: timestamp,
      },
    }));

    const released = await teamReleaseTaskClaim(teamName, 'task-1', 'token-2', 'worker-2', cwd);
    expect(released).toEqual({ ok: true, task: expect.objectContaining({ status: 'pending' }) });

    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.task.recovery_adoption).toBeUndefined();
    const onDiskAfterClaim = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
    expect(onDiskAfterClaim.recovery_adoption).toBeUndefined();

    const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
    expect(renewed.ok).toBe(true);
    if (renewed.ok) {
      expect(Date.parse(renewed.task.claim!.leased_until)).toBeGreaterThan(Date.now() + 14 * 60_000);
    }
  });

  it('renews a live recovery-adopted claim', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'token-2', leased_until: '2099-01-01T00:00:00.000Z' },
      recovery_adoption: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 4,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adopted_at: timestamp,
      },
    }));
    const result = await teamRenewTaskClaim(teamName, 'task-1', 'token-2', 'worker-2', cwd);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.task.claim?.token).toBe('token-2');
  });

  it('fences a recovery-adopted claim against a stale token or its worker\'s active recovery', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'token-2', leased_until: '2099-01-01T00:00:00.000Z' },
      recovery_adoption: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 4,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adopted_at: timestamp,
      },
    }));
    const stale = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-2', cwd);
    expect(stale).toEqual({ ok: false, error: 'claim_conflict' });

    const teamConfigPath = join(teamRoot(cwd), 'config.json');
    const cfg = JSON.parse(await readFile(teamConfigPath, 'utf8')) as Record<string, unknown>;
    cfg.active_recovery = {
      request_id: 'req-recovery-2',
      recovery_id: 'rec-2',
      worker_name: 'worker-2',
      owner_epoch: 2,
      owner_nonce: 'nonce-2',
      phase: 'reserved',
      state_revision: 2,
      created_at: timestamp,
      updated_at: timestamp,
    };
    await writeFile(teamConfigPath, JSON.stringify(cfg, null, 2));
    const fencedStale = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-2', cwd);
    expect(fencedStale).toEqual({ ok: false, error: 'claim_conflict' });
    const fenced = await teamRenewTaskClaim(teamName, 'task-1', 'token-2', 'worker-2', cwd);
    expect(fenced).toEqual({ ok: false, error: 'claim_conflict' });
  });

  it('lets a recovery-adopted claim renewed at 10 minutes complete at 20', async () => {
    await writeTeamConfig(cwd);
    const start = Date.parse(timestamp);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start);
      await writeTask(cwd, task('1', 'in_progress', {
        owner: 'worker-2',
        claim: { owner: 'worker-2', token: 'token-2', leased_until: new Date(start + 15 * 60_000).toISOString() },
        recovery_adoption: {
          recovery_id: 'rec-1',
          request_id: 'req-1',
          continuation_sequence: 4,
          checkpoint_path: '/tmp/checkpoint.json',
          checkpoint_hash: 'hash',
          replacement_worker: 'worker-2',
          replacement_generation: 2,
          adopted_at: timestamp,
        },
      }));

      vi.setSystemTime(start + 10 * 60_000);
      const renewed = await teamRenewTaskClaim(teamName, 'task-1', 'token-2', 'worker-2', cwd);
      expect(renewed.ok).toBe(true);

      vi.setSystemTime(start + 20 * 60_000);
      const completed = await teamTransitionTaskStatus(teamName, 'task-1', 'in_progress', 'completed', 'token-2', cwd);
      expect(completed).toEqual({ ok: true, task: expect.objectContaining({ status: 'completed' }) });
    } finally {
      vi.useRealTimers();
    }
  });

  it('still rejects renewal once the released adoption task is reserved for recovery', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'token-2', leased_until: new Date(Date.now() + 60_000).toISOString() },
      recovery_adoption: {
        recovery_id: 'rec-1',
        request_id: 'req-1',
        continuation_sequence: 4,
        checkpoint_path: '/tmp/checkpoint.json',
        checkpoint_hash: 'hash',
        replacement_worker: 'worker-2',
        replacement_generation: 2,
        adopted_at: timestamp,
      },
    }));
    const released = await teamReleaseTaskClaim(teamName, 'task-1', 'token-2', 'worker-2', cwd);
    expect(released.ok).toBe(true);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    // a later recovery reservation on the reclaimed task still blocks renewal
    const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
    await writeTask(cwd, {
      ...onDisk,
      recovery_reservation: {
        recovery_id: 'rec-2',
        request_id: 'req-2',
        continuation_sequence: 5,
        checkpoint_path: '/tmp/checkpoint2.json',
        checkpoint_hash: 'hash-2',
        replacement_worker: 'worker-3',
        replacement_generation: 3,
        adoption_token_hash: 'adoption-hash-2',
        reserved_at: timestamp,
      },
    });
    const result = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'claim_conflict' });
  });

  it('rejects renewal with task_not_found error when the task does not exist', async () => {
    await writeTeamConfig(cwd);
    // Do not write any task file; use valid task ID that doesn't exist on disk
    const result = await teamRenewTaskClaim(teamName, 'task-999', 'token-1', 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'task_not_found' });
  });

  it('rejects renewal with claim_conflict and writes nothing when the claim lock is denied', async () => {
    const writeAtomic = vi.fn(async () => {});
    const readTask = vi.fn(async () => null);
    const result = await renewTaskClaim('1', 'token-1', 'worker-1', {
      teamName,
      cwd,
      readTask,
      readTeamConfig: async () => ({ workers: [{ name: 'worker-1' }] }),
      withTaskClaimLock: async () => ({ ok: false as const }),
      normalizeTask: (value) => value as never,
      isTerminalTaskStatus: () => false,
      taskFilePath: () => taskPath(cwd, '1'),
      writeAtomic,
    });
    expect(result).toEqual({ ok: false, error: 'claim_conflict' });
    expect(readTask).not.toHaveBeenCalled();
    expect(writeAtomic).not.toHaveBeenCalled();
  });

  it('fences renewal once dead-worker recovery is active for the owner', async () => {
    // Regression test: when recoverDeadWorkerV2 has persisted active_recovery marker,
    // a delayed renew-task-claim from old attempt must not update leased_until.
    // This prevents interference with recovery requeue saga which expects stable task state.
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'in_progress', {
      owner: 'worker-1',
      claim: { owner: 'worker-1', token: 'token-1', leased_until: '2099-01-01T00:00:00.000Z' },
    }));

    // Simulate active recovery marker in team config
    const teamConfigPath = join(teamRoot(cwd), 'config.json');
    const cfg = JSON.parse(await readFile(teamConfigPath, 'utf8')) as Record<string, unknown>;
    cfg.active_recovery = {
      request_id: 'req-recovery-1',
      recovery_id: 'rec-1',
      worker_name: 'worker-1',
      owner_epoch: 1,
      owner_nonce: 'nonce-1',
      phase: 'reserved',
      state_revision: 2,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    await writeFile(teamConfigPath, JSON.stringify(cfg, null, 2));

    const result = await teamRenewTaskClaim(teamName, 'task-1', 'token-1', 'worker-1', cwd);
    expect(result).toEqual({ ok: false, error: 'claim_conflict' });

    // Verify task state was not written
    const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
    expect(onDisk.claim?.leased_until).toBe('2099-01-01T00:00:00.000Z');
  });

  it('rejects claims once a worker launch attempt is no longer current', async () => {
    await writeTeamConfig(cwd);
    const teamConfigPath = join(teamRoot(cwd), 'config.json');
    const cfg = JSON.parse(await readFile(teamConfigPath, 'utf8')) as Record<string, unknown> & { workers: Array<Record<string, unknown>> };
    cfg.instance_id = '00000000-0000-4000-8000-000000000001';
    cfg.workers[0] = {
      ...cfg.workers[0],
      pane_id: '%2',
      worker_cli: 'claude',
      launch_attempt_id: '00000000-0000-4000-8000-000000000002',
    };
    await writeFile(teamConfigPath, JSON.stringify(cfg, null, 2));
    await writeTask(cwd, task('1', 'pending'));

    const previousAttempt = process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = '00000000-0000-4000-8000-000000000002';
    try {
      await expect(teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd)).resolves.toEqual({
        ok: false,
        error: 'claim_conflict',
      });
    } finally {
      if (previousAttempt === undefined) delete process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
      else process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = previousAttempt;
    }
    const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
    expect(onDisk).toMatchObject({ status: 'pending', version: 1 });
  });

  it('rejects claims while the worker recovery refusal settlement is still present', async () => {
    await writeTeamConfig(cwd);
    const teamConfigPath = join(teamRoot(cwd), 'config.json');
    const cfg = JSON.parse(await readFile(teamConfigPath, 'utf8')) as Record<string, unknown>;
    const now = new Date().toISOString();
    cfg.last_recovery = {
      request_id: 'req-1',
      recovery_id: 'rec-1',
      worker_name: 'worker-1',
      owner_epoch: 1,
      owner_nonce: 'nonce-1',
      phase: 'failed',
      state_revision: 1,
      created_at: now,
      updated_at: now,
    };
    await writeFile(teamConfigPath, JSON.stringify(cfg, null, 2));
    const settlementDir = join(teamRoot(cwd), 'recovery', 'refusal-settlement');
    await mkdir(settlementDir, { recursive: true });
    await writeFile(join(settlementDir, 'rec-1.json'), JSON.stringify({ worker_name: 'worker-1' }));
    await writeTask(cwd, task('1', 'pending'));

    await expect(teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd)).resolves.toEqual({
      ok: false,
      error: 'claim_conflict',
    });
    const onDisk = JSON.parse(await readFile(taskPath(cwd, '1'), 'utf8')) as TeamTask;
    expect(onDisk).toMatchObject({ status: 'pending', version: 1 });
  });

  it('claims a worker implied by worker_count while the roster is still empty', async () => {
    // Startup window: the leader has written worker_count but not the workers array yet, so the
    // claim fence must see the same implied roster the claim itself sees and not fence it.
    await writeTeamConfig(cwd);
    const teamConfigPath = join(teamRoot(cwd), 'config.json');
    const cfg = JSON.parse(await readFile(teamConfigPath, 'utf8')) as Record<string, unknown>;
    cfg.workers = [];
    await writeFile(teamConfigPath, JSON.stringify(cfg, null, 2));
    await writeTask(cwd, task('1', 'pending'));

    const previousAttempt = process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID;
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = '00000000-0000-4000-8000-000000000003';
    try {
      await expect(teamClaimTask(teamName, 'task-1', 'worker-2', null, cwd)).resolves.toMatchObject({
        ok: true,
        task: { owner: 'worker-2', status: 'in_progress' },
      });
    } finally {
      restoreEnv('OMC_WORKER_LAUNCH_ATTEMPT_ID', previousAttempt);
    }
  });
});

describe('renew-task-claim api dispatch', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-claim-renewal-api-'));
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('rejects the public renew-task-claim dispatch when required fields are missing', async () => {
    await writeTeamConfig(cwd);
    const missingWorker = await executeTeamApiOperation('renew-task-claim', {
      team_name: teamName,
      task_id: '1',
      claim_token: 'token-1',
    }, cwd);
    expect(missingWorker).toEqual({
      ok: false,
      operation: 'renew-task-claim',
      error: { code: 'invalid_input', message: 'team_name, task_id, claim_token, worker are required' },
    });

    const missingToken = await executeTeamApiOperation('renew-task-claim', {
      team_name: teamName,
      task_id: '1',
      worker: 'worker-1',
    }, cwd);
    expect(missingToken.ok).toBe(false);
    if (!missingToken.ok) expect(missingToken.error.code).toBe('invalid_input');
  });

  it('renews a live claim through the public dispatch envelope', async () => {
    await writeTeamConfig(cwd);
    await writeTask(cwd, task('1', 'pending'));
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const originalLease = Date.parse(claimed.task.claim!.leased_until);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(originalLease - 60_000);
      const result = await executeTeamApiOperation('renew-task-claim', {
        team_name: teamName,
        task_id: '1',
        claim_token: claimed.claimToken,
        worker: 'worker-1',
      }, cwd);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.operation).toBe('renew-task-claim');
        const data = result.data as { ok: boolean; task: TeamTask };
        expect(data.ok).toBe(true);
        expect(Date.parse(data.task.claim!.leased_until!)).toBeGreaterThan(originalLease);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
