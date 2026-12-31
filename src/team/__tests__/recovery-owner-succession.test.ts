import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync as createTempDir, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { canonicalRecoveryPayloadHash, reserveRecoveryRequest } from '../recovery-request-store.js';
import { recoveryOwnerBootstrapTestHooks } from '../runtime-owner-bootstrap-candidates.js';
import type { RecoveryOwnerBootstrap, RecoverDeadWorkerOwnerInput } from '../runtime-owner-client.js';
import { prepareRecoveryOwnerBootstrap } from '../runtime-v2.js';
import { absPath, TeamPaths } from '../state-paths.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { currentProcessStartIdentity, publishOwnerEpoch, readLatestOwnerEpoch } from '../team-owner-epoch.js';

const TEAM = 'recovery-team';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const REQUEST_ID = 'succession-request';
const RECOVERY_ID = 'succession-recovery';
// No process can hold this pid, so an epoch recorded with it is provably dead.
const DEAD_PID = 2_147_483_647;

type Predecessor = NonNullable<ReturnType<typeof readLatestOwnerEpoch>>;
type SavedConfig = {
  runtime_owner_epoch?: { epoch: number; nonce: string };
  active_recovery?: Record<string, unknown>;
};

let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
});

afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

function fixtureRoot(): string {
  const root = createTempDir(join(tmpdir(), 'recovery-owner-succession-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  return root;
}

function currentStart(): string {
  const start = currentProcessStartIdentity();
  if (!start) throw new Error('fixture process identity unavailable');
  return start;
}

function seedInstanceReservation(cwd: string): void {
  const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
  const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, TEAM));
  mkdirSync(join(reservationPath, '..'), { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(reservationPath, JSON.stringify({
    schema_version: 1,
    kind: 'team-instance-reservation',
    instance_id: binding.instance_id,
    team_name: binding.team_name,
    cwd: binding.cwd,
    workspace_hash: binding.workspace_hash,
    state_root: binding.state_root,
    phase: 'active',
    owner: { pid: process.pid, process_started_at: currentStart(), nonce: 'fixture-owner' },
    reservation_path: reservationPath,
    lifecycle_lock_path: absPath(cwd, TeamPaths.recoveryLifecycleLock(binding.workspace_hash, TEAM)),
    created_at: now,
    updated_at: now,
  }));
}

/** Writes the team config, the instance reservation, and the recovery request with its intent. */
function seedTeam(cwd: string, overrides: Record<string, unknown>): void {
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify({
    name: TEAM,
    instance_id: INSTANCE_ID,
    task: 'runtime owner succession',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    next_task_id: 1,
    state_revision: 1,
    ...overrides,
  }));
  seedInstanceReservation(cwd);
  const payload = {
    operation: 'recover-worker' as const,
    workspaceHash: createHash('sha256').update(cwd).digest('hex'),
    teamName: TEAM,
    workerName: 'worker-1',
    instanceId: INSTANCE_ID,
  };
  reserveRecoveryRequest(cwd, REQUEST_ID, payload, RECOVERY_ID);
  const intentPath = absPath(cwd, TeamPaths.recoveryIntent(TEAM, RECOVERY_ID));
  mkdirSync(join(intentPath, '..'), { recursive: true });
  writeFileSync(intentPath, JSON.stringify({
    schema_version: 1,
    kind: 'recover-worker',
    request_id: REQUEST_ID,
    recovery_id: RECOVERY_ID,
    operation: payload.operation,
    workspace_hash: payload.workspaceHash,
    payload_hash: canonicalRecoveryPayloadHash(payload),
    team_name: TEAM,
    worker_name: 'worker-1',
    instance_id: INSTANCE_ID,
    created_at: new Date().toISOString(),
  }));
}

function publishDeadPredecessor(cwd: string, nonce: string): Predecessor {
  return publishOwnerEpoch(cwd, TEAM, 1, { pid: DEAD_PID, processStartedAt: currentStart(), nonce });
}

function bootstrapOf(predecessor: Predecessor, nonce: string): RecoveryOwnerBootstrap {
  return {
    expectedEpoch: predecessor.epoch + 1,
    predecessorEpoch: predecessor.epoch,
    predecessorNonce: predecessor.nonce,
    predecessorPid: predecessor.pid,
    predecessorProcessStartedAt: predecessor.process_started_at,
    pid: process.pid,
    processStartedAt: currentStart(),
    nonce,
    recoveryId: RECOVERY_ID,
  };
}

function successorInput(cwd: string, bootstrap: RecoveryOwnerBootstrap): RecoverDeadWorkerOwnerInput {
  return { teamName: TEAM, cwd, workerName: 'worker-1', requestId: REQUEST_ID, instanceId: INSTANCE_ID, bootstrap };
}

/** The successor child publishes its candidate before the owner runs prepareRecoveryOwnerBootstrap. */
async function publishSuccessorCandidate(cwd: string, bootstrap: RecoveryOwnerBootstrap, predecessor: Predecessor): Promise<void> {
  await recoveryOwnerBootstrapTestHooks.publishCandidate(successorInput(cwd, bootstrap), RECOVERY_ID,
    bootstrap.expectedEpoch, bootstrap.nonce, bootstrap.pid, bootstrap.processStartedAt, predecessor);
}

function readSavedConfig(cwd: string): SavedConfig {
  return JSON.parse(readFileSync(absPath(cwd, TeamPaths.config(TEAM)), 'utf8')) as SavedConfig;
}

describe('recovery owner succession after an idle dead predecessor', () => {
  it('hands the epoch to the successor and opens its active recovery when the predecessor is dead', async () => {
    const cwd = fixtureRoot();
    try {
      const predecessor = publishDeadPredecessor(cwd, 'dead-owner');
      seedTeam(cwd, { runtime_owner_epoch: predecessor });
      const bootstrap = bootstrapOf(predecessor, 'successor-owner');
      await publishSuccessorCandidate(cwd, bootstrap, predecessor);

      await expect(prepareRecoveryOwnerBootstrap(successorInput(cwd, bootstrap))).resolves.toBeUndefined();

      expect(readLatestOwnerEpoch(cwd, TEAM)).toMatchObject({ epoch: 2, nonce: 'successor-owner' });
      expect(readSavedConfig(cwd)).toMatchObject({
        runtime_owner_epoch: { epoch: 2, nonce: 'successor-owner' },
        active_recovery: { request_id: REQUEST_ID, recovery_id: RECOVERY_ID, owner_epoch: 2, owner_nonce: 'successor-owner' },
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a predecessor epoch whose process is still alive', async () => {
    const cwd = fixtureRoot();
    try {
      const predecessor = publishOwnerEpoch(cwd, TEAM, 1, { pid: process.pid, processStartedAt: currentStart(), nonce: 'live-owner' });
      seedTeam(cwd, { runtime_owner_epoch: predecessor });
      const bootstrap = bootstrapOf(predecessor, 'successor-owner');
      await publishSuccessorCandidate(cwd, bootstrap, predecessor);

      await expect(prepareRecoveryOwnerBootstrap(successorInput(cwd, bootstrap))).rejects.toThrow('runtime_owner_bootstrap_fence_lost');
      expect(readLatestOwnerEpoch(cwd, TEAM)?.epoch).toBe(1);
      expect(readSavedConfig(cwd).active_recovery).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a bootstrap whose predecessor nonce is foreign to the dead epoch', async () => {
    const cwd = fixtureRoot();
    try {
      const predecessor = publishDeadPredecessor(cwd, 'dead-owner');
      seedTeam(cwd, { runtime_owner_epoch: predecessor });
      const bootstrap = { ...bootstrapOf(predecessor, 'successor-owner'), predecessorNonce: 'foreign-owner' };
      await publishSuccessorCandidate(cwd, bootstrap, predecessor);

      await expect(prepareRecoveryOwnerBootstrap(successorInput(cwd, bootstrap))).rejects.toThrow('runtime_owner_bootstrap_fence_lost');
      expect(readLatestOwnerEpoch(cwd, TEAM)?.epoch).toBe(1);
      expect(readSavedConfig(cwd).active_recovery).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('lets a repeated bootstrap finish after the successor epoch was published but not bound to the config', async () => {
    const cwd = fixtureRoot();
    try {
      const predecessor = publishDeadPredecessor(cwd, 'dead-owner');
      seedTeam(cwd, { runtime_owner_epoch: predecessor });
      const bootstrap = bootstrapOf(predecessor, 'successor-owner');
      await publishSuccessorCandidate(cwd, bootstrap, predecessor);
      // The interrupted first attempt published epoch 2 and stopped before the config save.
      publishOwnerEpoch(cwd, TEAM, 2, { pid: bootstrap.pid, processStartedAt: bootstrap.processStartedAt, nonce: bootstrap.nonce });
      expect(readSavedConfig(cwd).runtime_owner_epoch).toMatchObject({ epoch: 1, nonce: 'dead-owner' });

      await expect(prepareRecoveryOwnerBootstrap(successorInput(cwd, bootstrap))).resolves.toBeUndefined();

      expect(readSavedConfig(cwd)).toMatchObject({
        runtime_owner_epoch: { epoch: 2, nonce: 'successor-owner' },
        active_recovery: { request_id: REQUEST_ID, recovery_id: RECOVERY_ID, owner_epoch: 2, owner_nonce: 'successor-owner' },
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a dead predecessor while active recovery belongs to another request', async () => {
    const cwd = fixtureRoot();
    try {
      const predecessor = publishDeadPredecessor(cwd, 'dead-owner');
      const now = new Date().toISOString();
      seedTeam(cwd, { runtime_owner_epoch: predecessor, active_recovery: {
        request_id: 'other-request', recovery_id: 'other-recovery', worker_name: 'worker-1',
        owner_epoch: 1, owner_nonce: 'dead-owner', phase: 'reserved', state_revision: 1, created_at: now, updated_at: now,
      } });
      const bootstrap = bootstrapOf(predecessor, 'successor-owner');
      await publishSuccessorCandidate(cwd, bootstrap, predecessor);

      await expect(prepareRecoveryOwnerBootstrap(successorInput(cwd, bootstrap))).rejects.toThrow('runtime_owner_bootstrap_fence_lost');
      expect(readLatestOwnerEpoch(cwd, TEAM)?.epoch).toBe(1);
      expect(readSavedConfig(cwd).active_recovery).toMatchObject({ request_id: 'other-request' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
