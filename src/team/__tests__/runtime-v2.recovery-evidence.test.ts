import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const root = mkdtempSync(pathJoin(osTmpdir(), 'omc-recovery-evidence-import-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { getOmcRoot } from '../../lib/worktree-paths.js';
import { DEFAULT_TEAM_GOVERNANCE } from '../governance.js';
import { findPendingOwnedTask, hasCurrentWorkerStartupEvidence, isExactRecoverySidecar, workerTaskStartupFingerprint } from '../runtime-v2.js';
import { teamClaimTask, teamCreateTask, teamPublishTaskRecoveryCheckpoint, teamReopenFailedTask, teamTransitionTaskStatus, teamUpdateTask, teamWriteTaskApproval } from '../team-ops.js';
import type { RecoverDeadWorkerOwnerInput } from '../runtime-owner-client.js';
import { ensureRuntimeCheckpoints } from '../runtime-checkpoint.js';
import { selectTaskRecoveryCheckpoint } from '../task-recovery-checkpoint.js';
import { TeamPaths, absPath } from '../state-paths.js';
import type { TaskRecoveryCheckpoint, TeamConfig, TeamTask, TeamTaskV2 } from '../types.js';

const teamName = 'recovery-evidence-team';
const timestamp = '2026-12-20T10:00:00.000Z';

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

// Each test gets its own centralized state dir: every non-git cwd maps to the same `$OMC_STATE_DIR/non-git`,
// so a shared dir would leak task files from one test into the next.
let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), 'omc-recovery-evidence-state-'));
  process.env.OMC_STATE_DIR = stateDir;
});

afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

afterAll(() => {
  restoreEnv('HOME', environmentIsolation.previous.home);
  restoreEnv('USERPROFILE', environmentIsolation.previous.userProfile);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
});

async function writeTeamConfig(cwd: string): Promise<void> {
  const root = join(getOmcRoot(cwd), 'state', 'team', teamName);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({
    name: teamName,
    task: 'recovery evidence',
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

describe('startup evidence of a claim that finished quickly', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-recovery-evidence-'));
  });

  afterEach(async () => {
    restoreEnv('OMC_WORKER_LAUNCH_ATTEMPT_ID', undefined);
    await rm(cwd, { recursive: true, force: true });
  });

  it('counts the launch attempt of a claim that completed the task before the startup check', async () => {
    await writeTeamConfig(cwd);
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = 'attempt-1';
    await teamCreateTask(teamName, { subject: 'Quick task', description: 'finishes at once', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const done = await teamTransitionTaskStatus(teamName, 'task-1', 'in_progress', 'completed', claimed.claimToken, cwd, { result: 'done' });
    expect(done.ok).toBe(true);

    await expect(hasCurrentWorkerStartupEvidence(
      teamName,
      'worker-1',
      'task-1',
      cwd,
      { taskFingerprint: null, statusFingerprint: 'no-status' },
      'attempt-1',
    )).resolves.toBe(true);
  });
});

describe('own checkpoint as worker startup evidence', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-recovery-checkpoint-evidence-'));
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    restoreEnv('OMC_WORKER_LAUNCH_ATTEMPT_ID', undefined);
    await rm(cwd, { recursive: true, force: true });
  });

  async function readTaskFile(): Promise<TeamTaskV2> {
    return JSON.parse(await readFile(absPath(cwd, TeamPaths.taskFile(teamName, 'task-1')), 'utf8')) as TeamTaskV2;
  }

  async function writeTaskFile(task: TeamTaskV2): Promise<void> {
    await writeFile(absPath(cwd, TeamPaths.taskFile(teamName, task.id)), JSON.stringify(task, null, 2), 'utf8');
  }

  /** Claims task-1 as worker-1 in the given launch attempt and returns the claim token. */
  async function claimFirstTask(launchAttemptId: string): Promise<string> {
    process.env.OMC_WORKER_LAUNCH_ATTEMPT_ID = launchAttemptId;
    await teamCreateTask(teamName, { subject: 'Long task', description: 'takes a while', status: 'pending' }, cwd);
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    return claimed.claimToken;
  }

  /** Publishes worker-1's checkpoint under the given claim token at the task's current version. */
  async function publishCheckpoint(claimToken: string, sequence: number) {
    const task = await readTaskFile();
    const published = await teamPublishTaskRecoveryCheckpoint({
      teamName,
      taskId: 'task-1',
      workerName: 'worker-1',
      taskVersion: task.version,
      claimToken,
      sequence,
      resumePayload: { cursor: sequence },
    }, cwd);
    if (!published.ok) throw new Error(`publish failed: ${published.error}`);
    // The task id is stored normalized, so the checkpoint belongs to the task '1' that selection compares with.
    expect(published.checkpoint.task_id).toBe('1');
    return published;
  }

  /** Adoption hands task-1 to worker-1 under a new claim in a new attempt, and moves the version by two. */
  async function adoptTask(resumed: { path: string; checkpoint: TaskRecoveryCheckpoint }): Promise<void> {
    const task = await readTaskFile();
    await writeTaskFile({
      ...task,
      claim: { owner: 'worker-1', token: 'successor-token', leased_until: '2099-01-01T00:00:00.000Z', launch_attempt_id: 'attempt-2' },
      version: task.version + 2,
      recovery_adoption: {
        recovery_id: 'recovery-a',
        request_id: 'request-a',
        continuation_sequence: resumed.checkpoint.sequence,
        checkpoint_path: resumed.path,
        checkpoint_hash: resumed.checkpoint.resume_payload_hash,
        replacement_worker: 'worker-1',
        replacement_generation: 1,
        adopted_at: timestamp,
      },
    });
  }

  /** Re-binds the same claim to a new launch attempt, as a repeated adoption does, and moves the version by one. */
  async function rebindClaim(launchAttemptId: string): Promise<void> {
    const task = await readTaskFile();
    await writeTaskFile({ ...task, claim: { ...task.claim!, launch_attempt_id: launchAttemptId }, version: task.version + 1 });
  }

  /** The baseline a startup records, taken from the task as it stands: only evidence written after it can prove the start. */
  async function startupEvidence(workerName: string, launchAttemptId: string): Promise<boolean> {
    const baseline = { taskFingerprint: workerTaskStartupFingerprint(await readTaskFile()), statusFingerprint: 'no-status' };
    return hasCurrentWorkerStartupEvidence(teamName, workerName, 'task-1', cwd, baseline, launchAttemptId);
  }

  it('accepts a checkpoint the worker published under its current claim, though the baseline already shows the claim', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await publishCheckpoint(claimToken, 1);

    await expect(startupEvidence('worker-1', 'attempt-1')).resolves.toBe(true);
  });

  it('does not accept a claim without its own checkpoint when the baseline already shows the claim', async () => {
    await claimFirstTask('attempt-1');

    await expect(startupEvidence('worker-1', 'attempt-1')).resolves.toBe(false);
  });

  it('does not accept the checkpoint an adoption resumed from', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await adoptTask(await publishCheckpoint(claimToken, 1));

    // The selection finds the resumed checkpoint, so only its claim of the dead worker keeps it from proving the start.
    await expect(selectTaskRecoveryCheckpoint(teamName, await readTaskFile(), cwd)).resolves.toMatchObject({ ok: true, checkpoint: { claim_token: claimToken } });
    await expect(startupEvidence('worker-1', 'attempt-2')).resolves.toBe(false);
  });

  it('accepts the successor checkpoint published after adoption, with the baseline taken after that publication', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await adoptTask(await publishCheckpoint(claimToken, 1));
    await publishCheckpoint('successor-token', 2);

    await expect(startupEvidence('worker-1', 'attempt-2')).resolves.toBe(true);
  });

  it('does not accept the successor checkpoint once the same claim is rebound to a newer attempt', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await adoptTask(await publishCheckpoint(claimToken, 1));
    await publishCheckpoint('successor-token', 2);
    await rebindClaim('attempt-3');

    // The checkpoint was published at the version before the rebind, so the selection refuses it as stale.
    await expect(selectTaskRecoveryCheckpoint(teamName, await readTaskFile(), cwd)).resolves.toMatchObject({ ok: false, error: 'stale' });
    await expect(startupEvidence('worker-1', 'attempt-3')).resolves.toBe(false);
    await expect(startupEvidence('worker-1', 'attempt-2')).resolves.toBe(false);
  });

  it('does not accept a checkpoint of another worker', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await publishCheckpoint(claimToken, 1);

    await expect(startupEvidence('worker-2', 'attempt-1')).resolves.toBe(false);
  });

  it('does not accept a checkpoint of another launch attempt', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await publishCheckpoint(claimToken, 1);

    await expect(startupEvidence('worker-1', 'attempt-9')).resolves.toBe(false);
  });

  it('does not accept the checkpoint the runtime wrote for the stopped worker under its current claim', async () => {
    await claimFirstTask('attempt-1');
    await expect(ensureRuntimeCheckpoints(teamName, 'worker-1', cwd, 'worker_stopped')).resolves.toMatchObject([
      { ok: true, action: 'published', sequence: 1 },
    ]);

    await expect(startupEvidence('worker-1', 'attempt-1')).resolves.toBe(false);
  });

  it('accepts the worker checkpoint published after the runtime checkpoint of its stop', async () => {
    const claimToken = await claimFirstTask('attempt-1');
    await ensureRuntimeCheckpoints(teamName, 'worker-1', cwd, 'worker_stopped');
    await publishCheckpoint(claimToken, 2);

    await expect(startupEvidence('worker-1', 'attempt-1')).resolves.toBe(true);
  });
});

async function patchTeamConfig(cwd: string, patch: Record<string, unknown>): Promise<void> {
  const path = join(getOmcRoot(cwd), 'state', 'team', teamName, 'config.json');
  const config = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...config, ...patch }, null, 2), 'utf8');
}

async function setTaskFailureLimit(cwd: string, limit: number): Promise<void> {
  await patchTeamConfig(cwd, { task_failure_limit: limit });
}

/** Creates a task, fails it under its claim and reopens it for the same worker. */
async function createReopenedTask(cwd: string, subject: string, workerName: string): Promise<string> {
  const created = await teamCreateTask(teamName, { subject, description: `${subject} description`, status: 'pending' }, cwd);
  const claimed = await teamClaimTask(teamName, created.id, workerName, null, cwd);
  if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
  const failed = await teamTransitionTaskStatus(teamName, created.id, 'in_progress', 'failed', claimed.claimToken, cwd, { error: 'tests red' });
  expect(failed.ok).toBe(true);
  const reopened = await teamReopenFailedTask(teamName, created.id, { worker: workerName, limit: 3 }, cwd);
  expect(reopened).toMatchObject({ ok: true });
  return created.id;
}

describe('owned pending tasks offered to an idle recovery', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-recovery-owned-'));
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('offers a reopened task to its owner only, and not once it is claimed again', async () => {
    const id = await createReopenedTask(cwd, 'Retried task', 'worker-1');

    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toMatchObject({ id, status: 'pending', owner: 'worker-1' });
    await expect(findPendingOwnedTask(teamName, 'worker-2', cwd)).resolves.toBeUndefined();

    const claimed = await teamClaimTask(teamName, id, 'worker-1', null, cwd);
    expect(claimed.ok).toBe(true);
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toBeUndefined();
  });

  it('stops offering a task whose failures reach a limit lowered after the reopen', async () => {
    const id = await createReopenedTask(cwd, 'Retried task', 'worker-1');
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toMatchObject({ id });

    await setTaskFailureLimit(cwd, 1);
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toBeUndefined();
  });

  it('skips a task whose dependency is not completed and offers the one that is ready', async () => {
    const ready = await createReopenedTask(cwd, 'Independent', 'worker-1');
    await new Promise(resolve => setTimeout(resolve, 5));
    // Reopened last, so it is the first candidate; the blocked one must be skipped.
    const dependent = await createReopenedTask(cwd, 'Dependent', 'worker-1');
    // A claim refuses a task with an incomplete dependency, so the dependency is added after the reopen.
    await teamUpdateTask(teamName, dependent, { depends_on: [ready] }, cwd);

    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toMatchObject({ id: ready });
  });

  it('prefers the task reopened most recently over the lowest id', async () => {
    await createReopenedTask(cwd, 'Reopened first', 'worker-1');
    await new Promise(resolve => setTimeout(resolve, 5));
    const second = await createReopenedTask(cwd, 'Reopened second', 'worker-1');

    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toMatchObject({ id: second });
  });
});

describe('owned pending tasks a claim would refuse', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-recovery-refused-'));
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('does not offer a code-change task until the team requires no plan or the plan is approved', async () => {
    await patchTeamConfig(cwd, { governance: { ...DEFAULT_TEAM_GOVERNANCE, plan_approval_required: true } });
    const created = await teamCreateTask(teamName, {
      subject: 'Change code',
      description: 'needs an approved plan first',
      status: 'pending',
      owner: 'worker-1',
      requires_code_change: true,
    }, cwd);
    await expect(teamClaimTask(teamName, created.id, 'worker-1', null, cwd)).resolves.toMatchObject({ ok: false, error: 'blocked_dependency' });
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toBeUndefined();

    await teamWriteTaskApproval(teamName, {
      task_id: created.id,
      required: true,
      status: 'approved',
      reviewer: 'leader',
      decision_reason: 'plan accepted',
      decided_at: timestamp,
    }, cwd);
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toMatchObject({ id: created.id, owner: 'worker-1' });
  });

  it('does not offer a stacked task whose base task completed without a completion commit', async () => {
    await patchTeamConfig(cwd, { stack_base: true, worktree_mode: 'named' });
    const base = await teamCreateTask(teamName, { subject: 'Base', description: 'base work', status: 'pending', owner: 'worker-1' }, cwd);
    const claimed = await teamClaimTask(teamName, base.id, 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const done = await teamTransitionTaskStatus(teamName, base.id, 'in_progress', 'completed', claimed.claimToken, cwd, { result: 'done' });
    expect(done.ok).toBe(true);
    const stacked = await teamCreateTask(teamName, {
      subject: 'Stacked',
      description: 'builds on the base',
      status: 'pending',
      owner: 'worker-1',
      depends_on: [base.id],
      base_task_id: base.id,
    }, cwd);

    await expect(teamClaimTask(teamName, stacked.id, 'worker-1', null, cwd)).resolves.toMatchObject({ ok: false, error: 'stack_base_unavailable' });
    await expect(findPendingOwnedTask(teamName, 'worker-1', cwd)).resolves.toBeUndefined();
  });
});

describe('recovery sidecar of an adopted task', () => {
  const adoptionToken = 'adoption-token';
  const checkpointHash = 'a'.repeat(64);
  const active = {
    recovery_id: 'rec-1',
    request_id: 'req-1',
    worker_name: 'worker-1',
    phase: 'active',
    state_revision: 1,
    updated_at: timestamp,
  } as unknown as NonNullable<TeamConfig['active_recovery']>;
  const input = { requestId: 'req-1', workerName: 'worker-1', instanceId: 'instance-1' } as unknown as RecoverDeadWorkerOwnerInput;
  const sidecar = {
    schema_version: 1,
    recovery_id: 'rec-1',
    request_id: 'req-1',
    task_id: 'task-1',
    old_owner: 'worker-1',
    old_task_version: 1,
    old_claim_token: 'old-token',
    old_claim_leased_until: '2026-12-20T11:00:00.000Z',
    continuation_sequence: 1,
    checkpoint_path: '/checkpoints/task-1.json',
    checkpoint_hash: checkpointHash,
    replacement_worker: 'worker-1',
    replacement_generation: 1,
    adoption_token_hash: createHash('sha256').update(adoptionToken).digest('hex'),
    created_at: '2026-12-20T10:30:00.000Z',
  };
  const adoption = {
    recovery_id: 'rec-1',
    request_id: 'req-1',
    continuation_sequence: 1,
    checkpoint_path: '/checkpoints/task-1.json',
    checkpoint_hash: checkpointHash,
    replacement_worker: 'worker-1',
    replacement_generation: 1,
    adopted_at: '2026-12-20T10:40:00.000Z',
  };
  // Adoption moves the task to version old+2 with a claim held by the replacement, which keeps the dead worker's name.
  const adoptedTask = (overrides: Partial<TeamTask> = {}): TeamTask => ({
    id: 'task-1',
    subject: 'Adopted task',
    description: 'Taken over by the successor.',
    status: 'in_progress',
    created_at: timestamp,
    version: 3,
    owner: 'worker-1',
    claim: { owner: 'worker-1', token: 'successor-token', leased_until: '2099-01-01T00:00:00.000Z' },
    recovery_adoption: adoption,
    ...overrides,
  });

  it('accepts an adopted claim that was rebound to a new launch attempt (version old+3)', () => {
    const rebound = adoptedTask({
      version: 4,
      claim: { owner: 'worker-1', token: 'successor-token', leased_until: '2099-01-01T00:00:00.000Z', launch_attempt_id: 'attempt-2' },
    });
    expect(isExactRecoverySidecar(sidecar, rebound, input, active, 1, adoptionToken)).toBe(true);
  });

  it('accepts an adopted task that the successor completed after adoption', () => {
    const completed = adoptedTask({ status: 'completed', version: 4, claim: undefined, completed_at: timestamp });
    expect(isExactRecoverySidecar(sidecar, completed, input, active, 1, adoptionToken)).toBe(true);
  });

  it('still accepts the adopted claim at version old+2', () => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask(), input, active, 1, adoptionToken)).toBe(true);
  });

  it('rejects the sidecar when the adoption token does not match', () => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask(), input, active, 1, 'other-token')).toBe(false);
  });

  it('accepts an adopted task that failed after adoption without a claim', () => {
    const failed = adoptedTask({ status: 'failed', version: 4, claim: undefined, completed_at: timestamp });
    expect(isExactRecoverySidecar(sidecar, failed, input, active, 1, adoptionToken)).toBe(true);
  });

  it('rejects an adopted task whose version is below old+2', () => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask({ version: 2 }), input, active, 1, adoptionToken)).toBe(false);
  });

  it('rejects an adopted task that another worker owns', () => {
    const reowned = adoptedTask({
      owner: 'worker-2',
      claim: { owner: 'worker-2', token: 'successor-token', leased_until: '2099-01-01T00:00:00.000Z' },
    });
    expect(isExactRecoverySidecar(sidecar, reowned, input, active, 1, adoptionToken)).toBe(false);
  });

  it.each(['completed', 'failed'] as const)('rejects a %s adopted task that still holds a claim', status => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask({ status, version: 4 }), input, active, 1, adoptionToken)).toBe(false);
  });

  it.each(['pending', 'blocked'] as const)('rejects an adopted task in %s status', status => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask({ status, claim: undefined }), input, active, 1, adoptionToken)).toBe(false);
  });

  it('rejects an in_progress adopted task without a claim', () => {
    expect(isExactRecoverySidecar(sidecar, adoptedTask({ claim: undefined }), input, active, 1, adoptionToken)).toBe(false);
  });
});
