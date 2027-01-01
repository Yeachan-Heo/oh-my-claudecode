import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';

const environmentIsolation = await vi.hoisted(async () => {
  const [{ mkdtempSync, realpathSync: realPath }, { join: pathJoin }, { tmpdir: osTmpdir }] = await Promise.all([
    import('node:fs'),
    import('node:path'),
    import('node:os'),
  ]);
  const previous = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    omcHome: process.env.OMC_HOME,
    stateDir: process.env.OMC_STATE_DIR,
    leaseMs: process.env.OMC_TEAM_TASK_LEASE_MS,
  };
  const root = realPath.native(mkdtempSync(pathJoin(osTmpdir(), 'omc-remote-task-lease-import-')));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  delete process.env.OMC_TEAM_TASK_LEASE_MS;
  return { previous, root };
});

import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  teamAdoptRecoveryReservations,
  teamClaimTask,
  teamCreateTask,
  teamPublishTaskRecoveryCheckpoint,
  teamRenewTaskClaim,
} from '../team-ops.js';
import { TASK_CLAIM_LEASE_MS } from '../state/tasks.js';

const teamName = 'remote-lease-team';
const HOUR_MS = 3_600_000;
const LEASE_26H_MS = 26 * HOUR_MS;
const TOLERANCE_MS = 1_000;
const ADOPTION_PROOF = { recoveryId: 'recovery', requestId: 'request', replacementGeneration: 2, adoptionToken: 'adoption-token' };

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
  restoreEnv('OMC_HOME', environmentIsolation.previous.omcHome);
  restoreEnv('OMC_STATE_DIR', environmentIsolation.previous.stateDir);
  restoreEnv('OMC_TEAM_TASK_LEASE_MS', environmentIsolation.previous.leaseMs);
});

function teamRoot(cwd: string): string {
  return join(getOmcRoot(cwd), 'state', 'team', teamName);
}

function taskPath(cwd: string, taskId: string): string {
  return join(teamRoot(cwd), 'tasks', `task-${taskId}.json`);
}

async function writeTeamConfig(cwd: string): Promise<void> {
  await mkdir(teamRoot(cwd), { recursive: true });
  await writeFile(join(teamRoot(cwd), 'config.json'), JSON.stringify({
    name: teamName,
    task: 'remote task lease',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 2,
    max_workers: 20,
    workers: [
      { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] },
      { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [] },
    ],
    created_at: '2026-09-10T00:00:00.000Z',
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    leader_pane_id: null,
    hud_pane_id: null,
    resize_hook_name: null,
    resize_hook_target: null,
    lifecycle_state: 'active',
  }, null, 2), 'utf8');
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe('renewTaskClaim lease', () => {
  let cwd: string;

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-task-lease-renew-')));
    execFileSync('git', ['init', '-q'], { cwd });
    await writeTeamConfig(cwd);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'runs for a day', status: 'pending' }, cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  it('extends the claim to the requested lease', async () => {
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);

    const before = Date.now();
    const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd, LEASE_26H_MS);
    if (!renewed.ok) throw new Error(`renew failed: ${renewed.error}`);

    const lease = Date.parse(renewed.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(LEASE_26H_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(LEASE_26H_MS + TOLERANCE_MS);
  });

  it('keeps the default lease when no lease is passed', async () => {
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);

    const before = Date.now();
    const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
    if (!renewed.ok) throw new Error(`renew failed: ${renewed.error}`);

    const lease = Date.parse(renewed.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(TASK_CLAIM_LEASE_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(TASK_CLAIM_LEASE_MS + TOLERANCE_MS);
  });
});

describe('recovery adoption lease', () => {
  let cwd: string;
  const original = {
    id: '1',
    subject: 'Recover',
    description: 'adopted after a worker died',
    status: 'in_progress',
    owner: 'worker-1',
    version: 1,
    blocked_by: [],
    created_at: '2026-09-10T00:00:00.000Z',
    claim: { owner: 'worker-1', token: 'original-claim', leased_until: '2099-01-01T00:00:00.000Z' },
  };

  beforeEach(async () => {
    cwd = realpathSync.native(await mkdtemp(join(tmpdir(), 'omc-remote-task-lease-adopt-')));
    execFileSync('git', ['init', '-q'], { cwd });
    await writeTeamConfig(cwd);
  });

  afterEach(async () => {
    await rm(cwd, { recursive: true, force: true });
  });

  // Publishes a real checkpoint and leaves the task reserved for worker-2, as a recovery does before adoption.
  async function reserveTask(): Promise<void> {
    await mkdir(join(taskPath(cwd, '1'), '..'), { recursive: true });
    await writeFile(taskPath(cwd, '1'), JSON.stringify(original), 'utf8');
    const published = await teamPublishTaskRecoveryCheckpoint({
      teamName,
      taskId: '1',
      workerName: 'worker-1',
      taskVersion: 1,
      claimToken: 'original-claim',
      sequence: 1,
      resumePayload: { cursor: 1 },
      updatedAt: new Date().toISOString(),
    }, cwd);
    if (!published.ok) throw new Error('checkpoint publish failed');

    await writeFile(taskPath(cwd, '1'), JSON.stringify({
      id: '1',
      subject: 'Recover',
      description: 'adopted after a worker died',
      status: 'pending',
      version: 2,
      blocked_by: [],
      created_at: '2026-09-10T00:00:00.000Z',
      recovery_reservation: {
        recovery_id: ADOPTION_PROOF.recoveryId,
        request_id: ADOPTION_PROOF.requestId,
        continuation_sequence: 1,
        checkpoint_path: published.path,
        checkpoint_hash: published.checkpoint.resume_payload_hash,
        replacement_worker: 'worker-2',
        replacement_generation: ADOPTION_PROOF.replacementGeneration,
        adoption_token_hash: sha256(ADOPTION_PROOF.adoptionToken),
        reserved_at: '2026-09-10T00:00:00.000Z',
      },
    }), 'utf8');
  }

  it('grants the requested lease when a reservation is adopted', async () => {
    await reserveTask();

    const before = Date.now();
    const [result] = await teamAdoptRecoveryReservations(teamName, cwd, ['1'], 'worker-2', ADOPTION_PROOF, undefined, LEASE_26H_MS);
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);

    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(LEASE_26H_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(LEASE_26H_MS + TOLERANCE_MS);
  });

  it('keeps the default lease when no lease is passed', async () => {
    await reserveTask();

    const before = Date.now();
    const [result] = await teamAdoptRecoveryReservations(teamName, cwd, ['1'], 'worker-2', ADOPTION_PROOF);
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);

    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(TASK_CLAIM_LEASE_MS - TOLERANCE_MS);
    expect(lease).toBeLessThanOrEqual(TASK_CLAIM_LEASE_MS + TOLERANCE_MS);
  });
});
