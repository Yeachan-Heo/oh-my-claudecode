import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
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
  const root = mkdtempSync(pathJoin(osTmpdir(), 'omc-task-lease-ms-import-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_STATE_DIR = pathJoin(root, 'state');
  return { previous, root };
});

import { getOmcRoot } from '../../lib/worktree-paths.js';
import { teamClaimTask, teamCreateTask, teamRenewTaskClaim } from '../team-ops.js';
import { TASK_CLAIM_LEASE_MS, adoptRecoveryReservations, taskLeaseMs } from '../state/tasks.js';
import type { RecoveryTaskTransitionDeps } from '../state/tasks.js';
import type { TeamTaskV2 } from '../types.js';

const HOUR_MS = 3_600_000;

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

async function writeTeamConfig(cwd: string, teamName: string): Promise<void> {
  const root = join(getOmcRoot(cwd), 'state', 'team', teamName);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'config.json'), JSON.stringify({
    name: teamName,
    task: 'lease from env',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 1,
    max_workers: 20,
    workers: [{ name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [] }],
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

describe('taskLeaseMs', () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.OMC_TEAM_TASK_LEASE_MS;
    delete process.env.OMC_TEAM_TASK_LEASE_MS;
  });

  afterEach(() => {
    restoreEnv('OMC_TEAM_TASK_LEASE_MS', saved);
  });

  it('keeps the 15 minute default while the switch is unset', () => {
    expect(taskLeaseMs()).toBe(TASK_CLAIM_LEASE_MS);
  });

  it('falls back to the default for values that are not a positive number', () => {
    for (const raw of ['', '  ', 'abc', '0', '-5', 'NaN', 'Infinity']) {
      process.env.OMC_TEAM_TASK_LEASE_MS = raw;
      expect(taskLeaseMs(), `value ${JSON.stringify(raw)}`).toBe(TASK_CLAIM_LEASE_MS);
    }
  });

  it('uses the configured value and caps it at 4 h', () => {
    process.env.OMC_TEAM_TASK_LEASE_MS = String(2 * HOUR_MS);
    expect(taskLeaseMs()).toBe(2 * HOUR_MS);
    process.env.OMC_TEAM_TASK_LEASE_MS = String(100 * HOUR_MS);
    expect(taskLeaseMs()).toBe(4 * HOUR_MS);
  });
});

describe('claim and renewal lease from env', () => {
  let cwd: string;
  let saved: string | undefined;

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-task-lease-ms-'));
    saved = process.env.OMC_TEAM_TASK_LEASE_MS;
  });

  afterEach(async () => {
    restoreEnv('OMC_TEAM_TASK_LEASE_MS', saved);
    await rm(cwd, { recursive: true, force: true });
  });

  it('claims and renews with the configured lease when the switch is set', async () => {
    const teamName = 'lease-ms-env-team';
    process.env.OMC_TEAM_TASK_LEASE_MS = String(2 * HOUR_MS);
    await writeTeamConfig(cwd, teamName);
    await teamCreateTask(teamName, { subject: 'Long task', description: 'long lease', status: 'pending' }, cwd);

    const before = Date.now();
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    expect(Date.parse(claimed.task.claim!.leased_until) - before).toBeGreaterThanOrEqual(2 * HOUR_MS - 1000);

    const renewed = await teamRenewTaskClaim(teamName, 'task-1', claimed.claimToken, 'worker-1', cwd);
    if (!renewed.ok) throw new Error(`renew failed: ${renewed.error}`);
    expect(Date.parse(renewed.task.claim!.leased_until) - Date.now()).toBeGreaterThan(2 * HOUR_MS - 60_000);
  });

  it('keeps the 15 minute lease when the switch is unset', async () => {
    const teamName = 'lease-ms-default-team';
    delete process.env.OMC_TEAM_TASK_LEASE_MS;
    await writeTeamConfig(cwd, teamName);
    await teamCreateTask(teamName, { subject: 'Short task', description: 'default lease', status: 'pending' }, cwd);

    const before = Date.now();
    const claimed = await teamClaimTask(teamName, 'task-1', 'worker-1', null, cwd);
    if (!claimed.ok) throw new Error(`claim failed: ${claimed.error}`);
    const lease = Date.parse(claimed.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(TASK_CLAIM_LEASE_MS - 1000);
    expect(lease).toBeLessThanOrEqual(TASK_CLAIM_LEASE_MS + 1000);
  });
});

describe('recovery adoption lease from env', () => {
  const teamName = 'lease-ms-adoption-team';
  const checkpoint = {
    schema_version: 1 as const, team_name: teamName, task_id: '1', worker_name: 'dead-worker', sequence: 4,
    task_version: 3, claim_token: 'old-token', resume_payload_hash: 'checkpoint-hash', resume_payload: { cursor: 4 },
    updated_at: '2026-01-01T00:00:00.000Z',
  };

  function reservedTask(): TeamTaskV2 {
    return {
      id: '1', subject: 'Recover', description: 'task', status: 'pending', version: 4,
      recovery_reservation: {
        recovery_id: 'recovery', request_id: 'request', continuation_sequence: 4, checkpoint_path: '/checkpoint',
        checkpoint_hash: 'checkpoint-hash', replacement_worker: 'replacement', replacement_generation: 2,
        adoption_token_hash: 'adoption-hash', reserved_at: '2026-01-01T00:00:00.000Z',
      },
    } as TeamTaskV2;
  }

  function adoptionDeps(task: TeamTaskV2): RecoveryTaskTransitionDeps {
    const tasks: Record<string, TeamTaskV2> = { '1': task };
    return {
      teamName, cwd: '/unused',
      readTeamConfig: async () => ({ workers: [{ name: 'dead-worker' }, { name: 'replacement' }] }),
      readTask: async (_team, id) => tasks[id] ?? null,
      withTaskClaimLock: async (_team, _id, _cwd, fn) => ({ ok: true as const, value: await fn() }),
      normalizeTask: (value) => value as TeamTaskV2,
      isTerminalTaskStatus: () => false,
      taskFilePath: (_team, id) => id,
      writeAtomic: async (path, data) => { tasks[path] = JSON.parse(data) as TeamTaskV2; },
      readRecoverySidecar: async () => null,
      writeRecoverySidecar: async () => undefined,
      selectRecoveryCheckpoint: async () => ({ ok: true as const, checkpoint, path: '/checkpoint' }),
      readRecoveryCheckpoint: async () => ({ ok: true as const, checkpoint, path: '/checkpoint' }),
      verifyAdoptionToken: (candidate, hash) => candidate === 'adoption-token' && hash === 'adoption-hash',
    };
  }

  const proof = { recoveryId: 'recovery', requestId: 'request', replacementGeneration: 2, adoptionToken: 'adoption-token' };
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.OMC_TEAM_TASK_LEASE_MS;
  });

  afterEach(() => {
    restoreEnv('OMC_TEAM_TASK_LEASE_MS', saved);
  });

  it('grants the configured lease when a reservation is adopted with the switch set', async () => {
    process.env.OMC_TEAM_TASK_LEASE_MS = String(2 * HOUR_MS);
    const before = Date.now();
    const [result] = await adoptRecoveryReservations(['1'], 'replacement', proof, adoptionDeps(reservedTask()));
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);
    expect(result.replayed).toBe(false);
    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(2 * HOUR_MS - 1000);
    expect(lease).toBeLessThanOrEqual(2 * HOUR_MS + 1000);
  });

  it('keeps the 15 minute lease on adoption while the switch is unset', async () => {
    delete process.env.OMC_TEAM_TASK_LEASE_MS;
    const before = Date.now();
    const [result] = await adoptRecoveryReservations(['1'], 'replacement', proof, adoptionDeps(reservedTask()));
    if (!result.ok) throw new Error(`adoption failed: ${result.error}`);
    const lease = Date.parse(result.task.claim!.leased_until) - before;
    expect(lease).toBeGreaterThanOrEqual(TASK_CLAIM_LEASE_MS - 1000);
    expect(lease).toBeLessThanOrEqual(TASK_CLAIM_LEASE_MS + 1000);
  });
});
