import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync as createTempDir, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { canonicalRecoveryPayloadHash, readRecoveryOutcome, readRecoveryRequestReservation, reserveRecoveryRequest, writeRecoveryFinal } from '../recovery-request-store.js';
import { createRecoveryOwnerClient, isExpectedRecoveryOwnerSuccessor, parseRecoveryIntent, recoveryOwnerBootstrapTestHooks, requestRuntimeOwnerRecovery, setRuntimeOwnerDispatch, withRecoveryAdmissionLock, type RecoverDeadWorkerOwnerInput } from '../runtime-owner-client.js';
import type { RecoverDeadWorkerV2Result } from '../types.js';
import { absPath, TeamPaths } from '../state-paths.js';

import { currentProcessStartIdentity, isProcessIdentityDead, isValidProcessStartIdentity, publishOwnerEpoch } from '../team-owner-epoch.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { executeRecoverDeadWorkerV2Owner, finalizeRecoveryOwnerResult, prepareRecoveryOwnerBootstrap } from '../runtime-v2.js';
import { readRevisionedTeamConfig, saveTeamConfigAtRevision } from '../monitor.js';
import { teamAdoptRecoveryReservations, teamPublishTaskRecoveryCheckpoint, teamRequeueRecoveredTask } from '../team-ops.js';

let previousHome: string | undefined;
let previousUserProfile: string | undefined;
let previousOmcStateDir: string | undefined;
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  previousHome = process.env.HOME;
  previousUserProfile = process.env.USERPROFILE;
  previousOmcStateDir = process.env.OMC_STATE_DIR;
});

function setFixtureEnv(root: string): void {
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
}

function mkdtempSync(prefix: string): string {
  const root = realpathSync.native(createTempDir(prefix));
  setFixtureEnv(root);
  return root;
}

function hostValidDeadProcessStartIdentity(pid: number): string {
  const current = currentProcessStartIdentity();
  expect(current).not.toBeNull();
  expect(isValidProcessStartIdentity(current)).toBe(true);

  const darwin = /^darwin:([1-9]\d*):(\d+)$/.exec(current!);
  const numeric = /^(linux|win32):([1-9]\d*)$/.exec(current!);
  let dead: string;
  if (darwin) {
    const micros = Number(darwin[2]);
    dead = micros === 0
      ? `darwin:${Number(darwin[1]) + 1}:0`
      : `darwin:${darwin[1]}:${micros === 999_999 ? micros - 1 : micros + 1}`;
  } else if (numeric) {
    dead = `${numeric[1]}:${Number(numeric[2]) + 1}`;
  } else {
    const separator = current!.indexOf(':');
    dead = `${current!.slice(0, separator)}:${current!.slice(separator + 1)}-different`;
  }

  expect(dead).not.toBe(current);
  expect(isValidProcessStartIdentity(dead)).toBe(true);
  expect(isProcessIdentityDead({ pid, process_started_at: dead })).toBe(true);
  return dead;
}

type LiveOwnerProcess = { pid: number; child: ChildProcess; exited: Promise<void> };

/** Restores a liveness probe and stops a live owner process when a test ends, including after a timeout. */
let liveOwnerCleanup: (() => void) | undefined;

async function startLiveOwnerProcess(): Promise<LiveOwnerProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore', windowsHide: true });
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => resolve());
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  if (child.pid === undefined) throw new Error('live owner process has no pid');
  return { pid: child.pid, child, exited };
}

afterEach(() => {
  vi.useRealTimers();
  setRuntimeOwnerDispatch(undefined);
  recoveryOwnerBootstrapTestHooks.spawn(undefined);
  liveOwnerCleanup?.();
  liveOwnerCleanup = undefined;
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
  if (previousOmcStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = previousOmcStateDir;
});

function publishSuccess(cwd: string, requestId: string): RecoverDeadWorkerV2Result {
  const reservation = readRecoveryRequestReservation(cwd, requestId);
  if (!reservation) throw new Error('reservation missing');
  const result: RecoverDeadWorkerV2Result = {
    outcome: 'recovered',
    committed: true,
    oldPaneId: '%1',
    newPaneId: '%2',
    requeuedTaskIds: [],
    continuationSequenceByTask: {},
    stateRevision: 4,
    activation: 'active',
    manifestSync: 'synced',
    servicesSync: 'synced',
    warnings: [],
    requestId,
    recoveryId: reservation.recovery_id,
    teamName: 'recovery-team',
    workerName: 'worker-1',
    updatedAt: new Date().toISOString(),
  };
  writeRecoveryFinal(cwd, {
    schema_version: 1,
    kind: 'final',
    request_id: requestId,
    recovery_id: result.recoveryId,
    team_name: result.teamName,
    worker_name: result.workerName,
    outcome: 'succeeded',
    result,
    continuation: 'none',
    adoption: 'not_started',
    services: 'synced',
    manifest: 'synced',
    completed_at: result.updatedAt,
    expires_at: '2099-01-01T00:00:00.000Z',
  });
  return result;
}

function validV2Config(teamName: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: teamName,
    instance_id: INSTANCE_ID,
    task: 'runtime owner recovery',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: new Date().toISOString(),
    tmux_session: `${teamName}:0`,
    next_task_id: 1,
    state_revision: 1,
    ...overrides,
  };
}

function seedInstanceReservation(cwd: string, teamName = 'recovery-team'): void {
  const binding = createTeamInstanceBinding({ teamName, cwd, instanceId: INSTANCE_ID });
  const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, teamName));
  mkdirSync(join(reservationPath, '..'), { recursive: true });
  const now = new Date().toISOString();
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture process identity unavailable');
  writeFileSync(reservationPath, JSON.stringify({
    schema_version: 1,
    kind: 'team-instance-reservation',
    instance_id: binding.instance_id,
    team_name: binding.team_name,
    cwd: binding.cwd,
    workspace_hash: binding.workspace_hash,
    state_root: binding.state_root,
    phase: 'active',
    owner: { pid: process.pid, process_started_at: processStartedAt, nonce: 'fixture-owner' },
    reservation_path: reservationPath,
    lifecycle_lock_path: absPath(cwd, TeamPaths.recoveryLifecycleLock(binding.workspace_hash, teamName)),
    created_at: now,
    updated_at: now,
  }));
}

function seedV2Team(cwd: string, teamName = 'recovery-team'): void {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  const manifestPath = absPath(cwd, TeamPaths.manifest(teamName));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
  writeFileSync(manifestPath, JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));
  seedInstanceReservation(cwd, teamName);
}

function seedOwnedV2Team(cwd: string, teamName = 'recovery-team'): void {
  seedV2Team(cwd, teamName);
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error('fixture process identity unavailable');
  const owner = publishOwnerEpoch(cwd, teamName, 1, {
    pid: process.pid,
    processStartedAt,
    nonce: 'fixture-runtime-owner',
  });
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  writeFileSync(configPath, JSON.stringify(validV2Config(teamName, {
    lifecycle_state: 'active',
    runtime_owner_epoch: owner,
  })));
}

function seedBootstrapRecoveryRequest(
  cwd: string,
  teamName: string,
  requestId: string,
  recoveryId: string,
): void {
  const payload = { operation: 'recover-worker' as const,
    workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: INSTANCE_ID };
  reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
  const intentPath = absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId));
  mkdirSync(join(intentPath, '..'), { recursive: true });
  writeFileSync(intentPath, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
    recovery_id: recoveryId, operation: payload.operation, workspace_hash: payload.workspaceHash,
    payload_hash: canonicalRecoveryPayloadHash(payload), team_name: teamName, worker_name: 'worker-1',
    instance_id: INSTANCE_ID,
    created_at: new Date().toISOString() }));
}

describe('runtime owner durable request admission', () => {
  it('joins concurrent copies of the same request and never dispatches owner effects twice', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-replay-'));
    try {
      seedV2Team(cwd);
      const dispatch = vi.fn(async input => {
        await new Promise(resolve => setTimeout(resolve, 100));
        return publishSuccess(input.cwd, input.requestId);
      });
      setRuntimeOwnerDispatch(dispatch);
      const input = { teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'request-a', instanceId: INSTANCE_ID, timeoutMs: 180_000 };

      const [first, joined] = await Promise.all([
        requestRuntimeOwnerRecovery(input),
        requestRuntimeOwnerRecovery(input),
      ]);
      const replay = await requestRuntimeOwnerRecovery(input);

      expect(joined).toEqual(first);
      expect(replay).toEqual(first);
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('aliases concurrent identical requests to one recovery identity and one owner dispatch', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-alias-'));
    try {
      seedV2Team(cwd);
      const dispatch = vi.fn(async input => {
        await new Promise(resolve => setTimeout(resolve, 200));
        return publishSuccess(input.cwd, input.requestId);
      });
      setRuntimeOwnerDispatch(dispatch);

      const [first, second] = await Promise.all([
        requestRuntimeOwnerRecovery({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'request-a', instanceId: INSTANCE_ID, timeoutMs: 180_000 }),
        requestRuntimeOwnerRecovery({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'request-b', instanceId: INSTANCE_ID, timeoutMs: 180_000 }),
      ]);

      expect(first.recoveryId).toBe(second.recoveryId);
      expect(dispatch).toHaveBeenCalledTimes(1);

      const later = await requestRuntimeOwnerRecovery({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'request-c', instanceId: INSTANCE_ID, timeoutMs: 180_000 });
      expect(later.recoveryId).not.toBe(first.recoveryId);
      expect(dispatch).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects self-inconsistent immutable reservations before intent, final, or owner effects', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-inconsistent-reservation-'));
    try {
      seedV2Team(cwd);
      const requestId = 'inconsistent-request';
      const workspaceHash = createHash('sha256').update(cwd).digest('hex');
      const path = absPath(cwd, TeamPaths.recoveryRequestPending(requestId));
      const configPath = absPath(cwd, TeamPaths.config('recovery-team'));
      const mutations: Array<[string, string | RegExp, string]> = [
        ['team', '"team_name":"recovery-team"', '"team_name":"other-team"'],
        ['worker', '"worker_name":"worker-1"', '"worker_name":"worker-2"'],
        ['workspace', `"workspace_hash":"${workspaceHash}"`, `"workspace_hash":"${'b'.repeat(64)}"`],
        ['operation', '"operation":"recover-worker"', '"operation":"recover-workeX"'],
        ['payload hash', /"payload_hash":"[a-f0-9]{64}"/, `"payload_hash":"${'b'.repeat(64)}"`],
      ];
      for (const [name, from, to] of mutations) {
        reserveRecoveryRequest(cwd, requestId, { operation: 'recover-worker', workspaceHash,
          teamName: 'recovery-team', workerName: 'worker-1', instanceId: INSTANCE_ID }, 'recovery-inconsistent');
        const bytes = readFileSync(path, 'utf8');
        writeFileSync(path, bytes.replace(from, to));
        const configBytes = readFileSync(configPath, 'utf8');
        const dispatch = vi.fn();
        const client = createRecoveryOwnerClient(dispatch, { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
        await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
          requestId, instanceId: INSTANCE_ID, timeoutMs: 100 }), name).rejects.toThrow('malformed_recovery_request_reservation');
        expect(dispatch, name).not.toHaveBeenCalled();
        expect(existsSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', 'recovery-inconsistent'))), name).toBe(false);
        expect(existsSync(absPath(cwd, TeamPaths.recoveryRequestResult(requestId))), name).toBe(false);
        expect(readFileSync(configPath, 'utf8'), name).toBe(configBytes);
        unlinkSync(path);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('reconstructs a missing canonical intent after a crash following reservation publication', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-missing-intent-'));
    try {
      seedV2Team(cwd);
      reserveRecoveryRequest(cwd, 'request-crash', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'recovery-team', workerName: 'worker-1', instanceId: INSTANCE_ID }, 'recovery-crash');
      const dispatch = vi.fn(async input => publishSuccess(input.cwd, input.requestId));
      setRuntimeOwnerDispatch(dispatch);
      const pending = requestRuntimeOwnerRecovery({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'request-crash', instanceId: INSTANCE_ID, timeoutMs: 180_000 });
      const intentPath = absPath(cwd, TeamPaths.recoveryIntent('recovery-team', 'recovery-crash'));
      for (let attempt = 0; attempt < 50 && !existsSync(intentPath); attempt++) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(existsSync(intentPath)).toBe(true);
      const result = publishSuccess(cwd, 'request-crash');
      await expect(pending).resolves.toEqual(result);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('bootstraps epoch 1 only when no owner exists and waits for the exact authoritative config fence', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-first-owner-'));
    try {
      seedV2Team(cwd);
      const bootstrapOwner = vi.fn(async (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => {
        expect(priorEpoch).toBeNull();
        const owner = publishOwnerEpoch(cwd, input.teamName, 1, { nonce: 'first-owner' });
        const configPath = absPath(cwd, TeamPaths.config(input.teamName));
        writeFileSync(configPath, JSON.stringify(validV2Config(input.teamName, { state_revision: 2, runtime_owner_epoch: owner })));
        publishSuccess(input.cwd, input.requestId);
        return true;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'first-owner-request', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ outcome: 'recovered' });
      expect(bootstrapOwner).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not bootstrap an unknown owner identity', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-unknown-'));
    try {
      seedV2Team(cwd);
      publishOwnerEpoch(cwd, 'recovery-team', 1, { nonce: 'unknown-owner' });
      writeFileSync(absPath(cwd, TeamPaths.ownerEpoch('recovery-team', 1)), '{');
      const bootstrapOwner = vi.fn(async () => true);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'unknown-owner-request', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ error: 'recovery_request_timeout' });
      expect(readRecoveryOutcome(cwd, 'unknown-owner-request')).not.toMatchObject({ kind: 'final' });
      expect(bootstrapOwner).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('bootstraps exactly one successor after a positively dead owner epoch and leaves execution to that owner', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-successor-'));
    try {
      seedV2Team(cwd);
      publishOwnerEpoch(cwd, 'recovery-team', 1, {
        pid: process.pid, processStartedAt: hostValidDeadProcessStartIdentity(process.pid), nonce: 'dead-owner',
      });
      const dispatch = vi.fn();
      const bootstrapOwner = vi.fn(async (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => {
        expect(priorEpoch).toBe(1);
        const owner = publishOwnerEpoch(cwd, 'recovery-team', 2, { nonce: 'successor-owner' });
        writeFileSync(absPath(cwd, TeamPaths.config('recovery-team')), JSON.stringify(
          validV2Config('recovery-team', { state_revision: 2, runtime_owner_epoch: owner }),
        ));
        publishSuccess(input.cwd, input.requestId);
        return true;
      });
      const client = createRecoveryOwnerClient(dispatch, { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'successor-request', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ outcome: 'recovered' });
      expect(bootstrapOwner).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('replays a canonical final after team deletion without publishing an empty-recovery result', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-deleted-final-'));
    try {
      seedOwnedV2Team(cwd);
      const requestId = 'deleted-final-request';
      const admissionDispatch = vi.fn(async (input: RecoverDeadWorkerOwnerInput) => publishSuccess(input.cwd, input.requestId));
      const admittingClient = createRecoveryOwnerClient(admissionDispatch,
        { minTimeoutMs: 1_000, maxTimeoutMs: 1_000, pollIntervalMs: 10 });
      const expected = await admittingClient.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId, instanceId: INSTANCE_ID, timeoutMs: 1_000 });
      const reservation = readRecoveryRequestReservation(cwd, requestId);
      expect(reservation).toMatchObject({ kind: 'reservation', request_id: requestId,
        team_name: 'recovery-team', worker_name: 'worker-1' });
      expect(expected.recoveryId).toBe(reservation?.recovery_id);
      expect(expected.recoveryId).not.toBe('');
      expect(admissionDispatch).toHaveBeenCalledTimes(1);

      unlinkSync(absPath(cwd, TeamPaths.config('recovery-team')));
      const bootstrapOwner = vi.fn(async () => true);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 1_000, maxTimeoutMs: 1_000, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId, instanceId: INSTANCE_ID, timeoutMs: 1_000 })).resolves.toEqual(expected);
      expect(bootstrapOwner).not.toHaveBeenCalled();
      expect(readRecoveryOutcome(cwd, requestId)).toMatchObject({
        kind: 'final', recovery_id: expected.recoveryId,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('returns a request-ID conflict after team deletion without publishing a new empty-recovery final', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-deleted-conflict-'));
    try {
      seedV2Team(cwd);
      reserveRecoveryRequest(cwd, 'deleted-conflict-request', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'other-team', workerName: 'worker-1', instanceId: INSTANCE_ID },
      'other-recovery');
      unlinkSync(absPath(cwd, TeamPaths.config('recovery-team')));
      const bootstrapOwner = vi.fn(async () => true);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'deleted-conflict-request', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({
        outcome: 'failed', error: 'recovery_attempt_conflict', recoveryId: 'other-recovery',
      });
      expect(bootstrapOwner).not.toHaveBeenCalled();
      expect(readRecoveryOutcome(cwd, 'deleted-conflict-request')).toBeNull();
      expect(readRecoveryRequestReservation(cwd, 'deleted-conflict-request')).toMatchObject({
        recovery_id: 'other-recovery', team_name: 'other-team',
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['absent', undefined, 'recovered'],
    ['malformed', '{', 'invalid_persisted_state'],
    ['stale', JSON.stringify({ schema_version: 2, state_revision: 0, name: 'recovery-team', instance_id: INSTANCE_ID }), 'recovered'],
  ] as const)('classifies revisioned config authority with a %s manifest', async (_manifestState, manifest, expected) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-config-authority-'));
    try {
      const teamName = 'recovery-team';
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      if (manifest !== undefined) writeFileSync(absPath(cwd, TeamPaths.manifest(teamName)), manifest);
      publishOwnerEpoch(cwd, teamName, 1, {
        pid: process.pid, processStartedAt: hostValidDeadProcessStartIdentity(process.pid), nonce: 'dead-owner',
      });
      const bootstrapOwner = vi.fn(async (input: RecoverDeadWorkerOwnerInput) => {
        publishOwnerEpoch(cwd, teamName, 2, { nonce: 'successor-owner' });
        publishSuccess(input.cwd, input.requestId);
        return true;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName, cwd, workerName: 'worker-1',
        requestId: `manifest-${_manifestState}`, instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject(
        expected === 'recovered' ? { outcome: 'recovered' } : { error: expected },
      );
      expect(bootstrapOwner).toHaveBeenCalledTimes(expected === 'recovered' ? 1 : 0);
      if (expected !== 'recovered') {
        expect(readRecoveryRequestReservation(cwd, `manifest-${_manifestState}`)).toBeNull();
        expect(readRecoveryOutcome(cwd, `manifest-${_manifestState}`)).toBeNull();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['incomplete revisioned', (() => {
      const incomplete = validV2Config('recovery-team');
      delete incomplete.worker_count;
      return incomplete;
    })()],
    ['negative revision', validV2Config('recovery-team', { state_revision: -1 })],
    ['malformed worker', validV2Config('recovery-team', { workers: [{ name: 'worker-1', index: 'bad' }], worker_count: 1 })],
    ['malformed owner', validV2Config('recovery-team', { runtime_owner_epoch: { epoch: 1, nonce: 'owner' } })],
    ['malformed service', validV2Config('recovery-team', { service_descriptor: { schema_version: 1, service_generation: 1 } })],
    ['malformed lifecycle', validV2Config('recovery-team', { lifecycle_state: 'unknown' })],
  ])('classifies %s authoritative config as invalid before owner effects', async (_name, config) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-malformed-config-'));
    try {
      const path = absPath(cwd, TeamPaths.config('recovery-team'));
      mkdirSync(join(path, '..'), { recursive: true });
      seedInstanceReservation(cwd, 'recovery-team');
      writeFileSync(path, JSON.stringify(config));
      const bootstrapOwner = vi.fn(async () => true);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: `malformed-${_name.replace(/\s+/g, '-')}`, instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ error: 'invalid_persisted_state' });
      expect(bootstrapOwner).not.toHaveBeenCalled();
      const requestId = `malformed-${_name.replace(/\s+/g, '-')}`;
      expect(readRecoveryRequestReservation(cwd, requestId)).toBeNull();
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('classifies only a complete unrevisioned config as legacy and a missing config as absent', async () => {
    const legacyCwd = mkdtempSync(join(tmpdir(), 'runtime-owner-legacy-config-'));
    const absentCwd = mkdtempSync(join(tmpdir(), 'runtime-owner-absent-config-'));
    try {
      setFixtureEnv(legacyCwd);
      const configPath = absPath(legacyCwd, TeamPaths.config('recovery-team'));
      mkdirSync(join(configPath, '..'), { recursive: true });
      const legacy = validV2Config('recovery-team');
      delete legacy.state_revision;
      writeFileSync(configPath, JSON.stringify(legacy));
      seedInstanceReservation(legacyCwd, 'recovery-team');
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd: legacyCwd, workerName: 'worker-1',
        requestId: 'legacy-config', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ error: 'runtime_v2_required' });
      expect(readRecoveryRequestReservation(legacyCwd, 'legacy-config')).toBeNull();
      expect(readRecoveryOutcome(legacyCwd, 'legacy-config')).toBeNull();
      setFixtureEnv(absentCwd);
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd: absentCwd, workerName: 'worker-1',
        requestId: 'absent-config', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ error: 'team_not_found' });
      expect(readRecoveryRequestReservation(absentCwd, 'absent-config')).toBeNull();
      expect(readRecoveryOutcome(absentCwd, 'absent-config')).toBeNull();
    } finally {
      rmSync(legacyCwd, { recursive: true, force: true });
      rmSync(absentCwd, { recursive: true, force: true });
    }
  });

  it('does not take over a verified live owner and keeps the request transient', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-live-'));
    try {
      seedV2Team(cwd);
      publishOwnerEpoch(cwd, 'recovery-team', 1, { nonce: 'live-owner' });
      const bootstrapOwner = vi.fn(async (_input: RecoverDeadWorkerOwnerInput, _priorEpoch: number | null) => true);
      const dispatch = vi.fn();
      const client = createRecoveryOwnerClient(dispatch, { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'live-request', instanceId: INSTANCE_ID, timeoutMs: 100 })).resolves.toMatchObject({ error: 'recovery_request_timeout' });
      expect(bootstrapOwner).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('returns the exact typed timeout while leaving the durable intent pending', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-timeout-'));
    try {
      seedV2Team(cwd);
      const neverSettles = new Promise<RecoverDeadWorkerV2Result>(() => undefined);
      const client = createRecoveryOwnerClient(vi.fn(() => neverSettles),
        { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      const result = await client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'request-timeout', instanceId: INSTANCE_ID, timeoutMs: 100 });
      const reservation = readRecoveryRequestReservation(cwd, 'request-timeout');
      expect(reservation).not.toBeNull();
      expect(result).toEqual({
        outcome: 'failed', committed: false, error: 'recovery_request_timeout', requestId: 'request-timeout',
        recoveryId: reservation!.recovery_id, teamName: 'recovery-team', workerName: 'worker-1',
        updatedAt: expect.any(String), message: 'Timed out waiting for the persistent recovery owner.',
      });
      expect(existsSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', reservation!.recovery_id)))).toBe(true);
      expect(readRecoveryOutcome(cwd, 'request-timeout')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a truncated existing canonical intent without dispatching owner effects', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-truncated-intent-'));
    try {
      seedV2Team(cwd);
      reserveRecoveryRequest(cwd, 'request-truncated', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'recovery-team', workerName: 'worker-1', instanceId: INSTANCE_ID },
      'recovery-truncated');
      const intentPath = absPath(cwd, TeamPaths.recoveryIntent('recovery-team', 'recovery-truncated'));
      mkdirSync(join(intentPath, '..'), { recursive: true });
      writeFileSync(intentPath, '{"schema_version":1');
      const dispatch = vi.fn(async input => publishSuccess(input.cwd, input.requestId));
      const client = createRecoveryOwnerClient(dispatch, { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'request-truncated', instanceId: INSTANCE_ID, timeoutMs: 100 })).rejects.toThrow('invalid_persisted_state');
      expect(dispatch).not.toHaveBeenCalled();
      expect(readRecoveryOutcome(cwd, 'request-truncated')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('rejects a tuple-matching incomplete final instead of replaying or dispatching', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-incomplete-final-'));
    try {
      seedV2Team(cwd);
      reserveRecoveryRequest(cwd, 'request-incomplete', { operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'recovery-team', workerName: 'worker-1', instanceId: INSTANCE_ID },
      'recovery-incomplete');
      writeFileSync(absPath(cwd, TeamPaths.recoveryRequestResult('request-incomplete')), JSON.stringify({
        schema_version: 1, kind: 'final', request_id: 'request-incomplete', recovery_id: 'recovery-incomplete',
        team_name: 'recovery-team', worker_name: 'worker-1', outcome: 'failed',
        result: { outcome: 'failed', requestId: 'request-incomplete', recoveryId: 'recovery-incomplete',
          teamName: 'recovery-team', workerName: 'worker-1', updatedAt: new Date().toISOString() },
        error: { code: 'worker_not_found', commit_uncertain: false }, continuation: 'none', adoption: 'not_started',
        services: 'terminal_degraded', manifest: 'repair_required', completed_at: new Date().toISOString(),
        expires_at: '2099-01-01T00:00:00.000Z' }));
      const dispatch = vi.fn(async input => publishSuccess(input.cwd, input.requestId));
      const client = createRecoveryOwnerClient(dispatch, { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'request-incomplete', instanceId: INSTANCE_ID, timeoutMs: 100 })).rejects.toThrow('invalid_persisted_state');
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('recovery admission lock crash takeover', () => {
  it('reclaims a complete lock record only after its PID identity is confirmed dead', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-stale-lock-'));
    try {
      const lockPath = absPath(cwd, TeamPaths.recoveryAdmissionLock('payload-hash'));
      mkdirSync(join(lockPath, '..'), { recursive: true });
      const processStartedAt = hostValidDeadProcessStartIdentity(2_147_483_647);
      writeFileSync(lockPath, JSON.stringify({ schema_version: 1, pid: 2_147_483_647,
        process_started_at: processStartedAt, nonce: 'crashed-owner', created_at: new Date().toISOString() }));

      const effect = vi.fn(() => 'reclaimed');
      await expect(withRecoveryAdmissionLock(cwd, 'payload-hash', effect)).resolves.toBe('reclaimed');
      expect(effect).toHaveBeenCalledTimes(1);
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(`${lockPath}.reclaim`)).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
  it('accepts only the exact child-owned successor epoch and fence', () => {
    const owner = { schema_version: 1 as const, epoch: 1, pid: 123, process_started_at: 'linux:456',
      nonce: 'owner', payload_hash: 'hash', created_at: new Date().toISOString() };
    expect(isExpectedRecoveryOwnerSuccessor(owner, 1, 123, 'linux:456', true)).toBe(true);
    expect(isExpectedRecoveryOwnerSuccessor({ ...owner, epoch: 2 }, 1, 123, 'linux:456', true)).toBe(false);
    expect(isExpectedRecoveryOwnerSuccessor({ ...owner, pid: 124 }, 1, 123, 'linux:456', true)).toBe(false);
    expect(isExpectedRecoveryOwnerSuccessor(owner, 1, 123, 'linux:999', true)).toBe(false);
    expect(isExpectedRecoveryOwnerSuccessor(owner, 1, 123, 'linux:456', false)).toBe(false);
    expect(isExpectedRecoveryOwnerSuccessor(owner, 1, 123, 'linux:456', true, 'different-owner')).toBe(false);
    expect(isExpectedRecoveryOwnerSuccessor(owner, 1, 123, 'linux:456', true, 'owner')).toBe(true);
  });

});

describe('runtime owner bootstrap spawn lifecycle regressions', () => {
  function seed(cwd: string, requestId: string, recoveryId: string): void {
    seedV2Team(cwd);
    seedBootstrapRecoveryRequest(cwd, 'recovery-team', requestId, recoveryId);
  }

  it('keeps reservation and intent pending when spawn throws synchronously', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-spawn-throw-'));
    try {
      const requestId = 'spawn-throw-request';
      const recoveryId = 'spawn-throw-recovery';
      seed(cwd, requestId, recoveryId);
      recoveryOwnerBootstrapTestHooks.spawn((() => { throw new Error('spawn failed'); }) as any);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, timeoutMs: 100 }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(readRecoveryRequestReservation(cwd, requestId)).toMatchObject({ recovery_id: recoveryId, kind: 'reservation' });
      expect(readRecoveryOutcome(cwd, requestId)).not.toMatchObject({ kind: 'final' });
      expect(existsSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', recoveryId)))).toBe(true);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each(['error', 'exit', 'signal'])('does not report readiness after child %s before publication', async kind => {
    const cwd = mkdtempSync(join(tmpdir(), `runtime-owner-child-${kind}-`));
    try {
      const requestId = `child-${kind}-request`;
      const recoveryId = `child-${kind}-recovery`;
      seed(cwd, requestId, recoveryId);
      recoveryOwnerBootstrapTestHooks.spawn((() => {
        const child = new EventEmitter() as EventEmitter & { pid?: number; exitCode?: number | null; signalCode?: NodeJS.Signals | null; unref: () => void };
        child.pid = process.pid;
        child.exitCode = null;
        child.signalCode = null;
        child.unref = () => {
          if (kind === 'error') child.emit('error', new Error('child failed'));
          else if (kind === 'signal') { child.signalCode = 'SIGTERM'; child.emit('exit', null, 'SIGTERM'); }
          else { child.exitCode = 1; child.emit('exit', 1, null); }
        };
        return child;
      }) as any);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, timeoutMs: 100 }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(readRecoveryOutcome(cwd, requestId)).not.toMatchObject({ kind: 'final' });
      expect(readRecoveryRequestReservation(cwd, requestId)).toMatchObject({ recovery_id: recoveryId });
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it('fails closed and stops the child when its identity is missing', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-child-identity-'));
    try {
      const requestId = 'child-identity-request';
      const recoveryId = 'child-identity-recovery';
      seed(cwd, requestId, recoveryId);
      const kill = vi.fn(() => true);
      recoveryOwnerBootstrapTestHooks.spawn((() => {
        const child = new EventEmitter() as EventEmitter & { pid?: number; exitCode?: number | null; signalCode?: NodeJS.Signals | null; unref: () => void; kill: typeof kill };
        child.pid = 2_147_483_647;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = kill;
        child.unref = () => undefined;
        return child;
      }) as any);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, timeoutMs: 100 }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(kill).toHaveBeenCalledWith('SIGKILL');
      expect(readRecoveryOutcome(cwd, requestId)).not.toMatchObject({ kind: 'final' });
      expect(existsSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', recoveryId)))).toBe(true);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it('never removes a foreign git lock when the owner bootstrap fails', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-foreign-git-lock-'));
    try {
      const requestId = 'foreign-git-lock-request';
      const recoveryId = 'foreign-git-lock-recovery';
      seed(cwd, requestId, recoveryId);
      const indexLock = join(cwd, '.git', 'index.lock');
      mkdirSync(join(cwd, '.git'), { recursive: true });
      writeFileSync(indexLock, 'held by another git process\n');
      recoveryOwnerBootstrapTestHooks.spawn((() => { throw new Error('spawn failed'); }) as any);
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true,
        minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, timeoutMs: 100 }))
        .resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(readFileSync(indexLock, 'utf8')).toBe('held by another git process\n');
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
});

describe('recovery owner client waiting for a dead owner', () => {
  it('raises a successor again from the waiting loop when the first raise of a dead owner published nothing', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-wait-successor-'));
    try {
      seedV2Team(cwd);
      publishOwnerEpoch(cwd, 'recovery-team', 1, {
        pid: process.pid, processStartedAt: hostValidDeadProcessStartIdentity(process.pid), nonce: 'dead-owner',
      });
      // The first raise publishes no successor, so the client must raise again while its request waits.
      let raises = 0;
      const bootstrapOwner = vi.fn(async (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => {
        expect(priorEpoch).toBe(1);
        raises += 1;
        if (raises === 1) return false;
        const owner = publishOwnerEpoch(cwd, 'recovery-team', 2, { nonce: 'successor-owner' });
        writeFileSync(absPath(cwd, TeamPaths.config('recovery-team')), JSON.stringify(
          validV2Config('recovery-team', { state_revision: 2, runtime_owner_epoch: owner })));
        publishSuccess(input.cwd, input.requestId);
        return true;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 20000, maxTimeoutMs: 20000, pollIntervalMs: 5, ownerRaiseRetryIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'wait-successor-request', instanceId: INSTANCE_ID, timeoutMs: 20000, callerEnvironment: true })).resolves.toMatchObject({ outcome: 'recovered' });
      expect(bootstrapOwner).toHaveBeenCalledTimes(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('raises a successor once when a live owner this client did not raise dies while the request waits', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-live-successor-'));
    const originalKill = process.kill;
    let livePid = 0;
    let liveProbes = 0;
    let onLiveProbe!: () => void;
    const liveProbed = new Promise<void>(resolve => { onLiveProbe = resolve; });
    // The liveness probe is synchronous, so its verdict is fixed once it has returned. The first raise probes the owner twice,
    // and so does each retry pass while the owner is live. The fifth probe is the first probe of the second retry pass, so the
    // test waits until the loop has already seen the live owner on an earlier pass, and a replacement on that pass fails the race.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      if (pid === livePid && ++liveProbes === 5) onLiveProbe();
      return originalKill.call(process, pid, signal);
    });
    liveOwnerCleanup = () => { killSpy.mockRestore(); };
    try {
      seedV2Team(cwd);
      const { pid, child, exited } = await startLiveOwnerProcess();
      liveOwnerCleanup = () => {
        killSpy.mockRestore();
        if (child.exitCode === null && child.signalCode === null) child.kill();
      };
      const processStartedAt = currentProcessStartIdentity(pid);
      if (!isValidProcessStartIdentity(processStartedAt)) throw new Error('fixture process identity unavailable');
      livePid = pid;
      publishOwnerEpoch(cwd, 'recovery-team', 1, { pid, processStartedAt, nonce: 'live-owner' });

      const bootstrapOwner = vi.fn(async (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => {
        const owner = publishOwnerEpoch(cwd, 'recovery-team', (priorEpoch ?? 0) + 1, { nonce: 'successor-owner' });
        writeFileSync(absPath(cwd, TeamPaths.config('recovery-team')), JSON.stringify(
          validV2Config('recovery-team', { state_revision: 2, runtime_owner_epoch: owner })));
        publishSuccess(input.cwd, input.requestId);
        return true;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 20000, maxTimeoutMs: 20000, pollIntervalMs: 5, ownerRaiseRetryIntervalMs: 10 });

      const pending = client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'live-owner-request', instanceId: INSTANCE_ID, timeoutMs: 20000, callerEnvironment: true });
      // The retry loop has seen the owner live; until that owner dies, no successor may be raised. A raise would resolve
      // `pending` before the probe, so the race fails instead of waiting.
      await Promise.race([liveProbed, pending]);
      expect(bootstrapOwner).not.toHaveBeenCalled();
      child.kill();
      await exited;

      await expect(pending).resolves.toMatchObject({ outcome: 'recovered' });
      expect(bootstrapOwner).toHaveBeenCalledTimes(1);
      expect(bootstrapOwner).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'live-owner-request' }), 1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('never replaces an owner this client raised itself once that owner dies', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-self-raised-dead-'));
    try {
      seedV2Team(cwd);
      const deadStartedAt = hostValidDeadProcessStartIdentity(process.pid);
      // The raised owner is dead from the moment it is published: the client must not raise again for it.
      const bootstrapOwner = vi.fn(async () => {
        publishOwnerEpoch(cwd, 'recovery-team', 1, { pid: process.pid, processStartedAt: deadStartedAt, nonce: 'self-raised-dead' });
        return true;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 300, maxTimeoutMs: 300, pollIntervalMs: 5, ownerRaiseRetryIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'self-raised-request', instanceId: INSTANCE_ID, timeoutMs: 300, callerEnvironment: true })).resolves.toMatchObject({ error: 'recovery_request_timeout' });
      expect(bootstrapOwner).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each<[string, true | undefined]>([
    ['with a caller environment', true],
    ['without a caller environment', undefined],
  ])('raises a missing owner at most three times in one epoch, %s', async (_label, callerEnvironment) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-retry-limit-'));
    try {
      seedV2Team(cwd);
      // Retries come every 10 ms, so a missing limit would raise again inside the quiet window below. The wait ends only
      // with a final result published after that window, so the wait never depends on a wall-clock deadline.
      let raises = 0;
      let fourthRaise!: () => void;
      const fourth = new Promise<void>(resolve => { fourthRaise = resolve; });
      const bootstrapOwner = vi.fn(async () => {
        raises += 1;
        if (raises === 4) fourthRaise();
        return false;
      });
      const client = createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
        minTimeoutMs: 60_000, maxTimeoutMs: 60_000, pollIntervalMs: 5, ownerRaiseRetryIntervalMs: 10 });

      const pending = client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1',
        requestId: 'retry-limit-request', instanceId: INSTANCE_ID, timeoutMs: 60_000,
        ...(callerEnvironment ? { callerEnvironment } : {}) });
      await fourth;
      await new Promise(resolve => setTimeout(resolve, 200));
      const raisesInWindow = raises;
      publishSuccess(cwd, 'retry-limit-request');
      await expect(pending).resolves.toMatchObject({ outcome: 'recovered' });
      expect(raisesInWindow).toBe(4);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('recovery owner client records a caller environment by name only', () => {
  it('records the names of missing launch variables the caller holds, never their values, and leaves payload_hash unchanged', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-caller-env-'));
    const heldName = 'OMC_TEST_CALLER_HELD_NAME';
    const absentName = 'OMC_TEST_CALLER_ABSENT_NAME';
    const heldValue = 'caller-held-value-0001';
    const previousHeld = process.env[heldName];
    process.env[heldName] = heldValue;
    delete process.env[absentName];
    try {
      seedV2Team(cwd);
      const missingNames = [heldName, absentName];
      writeFileSync(absPath(cwd, TeamPaths.config('recovery-team')), JSON.stringify(validV2Config('recovery-team', {
        worker_count: 2,
        workers: [
          { name: 'worker-1', index: 1, role: 'executor', assigned_tasks: [], launch_env_missing_names: missingNames },
          { name: 'worker-2', index: 2, role: 'executor', assigned_tasks: [], launch_env_missing_names: missingNames },
        ],
      })));
      const dispatch = vi.fn(() => new Promise<RecoverDeadWorkerV2Result>(() => undefined));
      const client = createRecoveryOwnerClient(dispatch, { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
      const expectedPayloadHash = canonicalRecoveryPayloadHash({ operation: 'recover-worker',
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName: 'recovery-team', workerName: 'worker-1',
        instanceId: INSTANCE_ID });

      await client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'caller-env-request',
        instanceId: INSTANCE_ID, timeoutMs: 100, callerEnvironment: true });
      const recoveryId = readRecoveryRequestReservation(cwd, 'caller-env-request')!.recovery_id;
      const raw = readFileSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', recoveryId)), 'utf8');
      const intent = parseRecoveryIntent(raw);
      expect(intent.caller_env).toEqual({ pid: process.pid, process_started_at: currentProcessStartIdentity(), names: [heldName] });
      expect(raw).not.toContain(heldValue);
      expect(intent.payload_hash).toBe(expectedPayloadHash);

      // A second worker gives a different payload, so this request is a separate intent that carries no caller environment.
      await client.recoverDeadWorker({ teamName: 'recovery-team', cwd, workerName: 'worker-2', requestId: 'plain-env-request',
        instanceId: INSTANCE_ID, timeoutMs: 100 });
      const plainRecoveryId = readRecoveryRequestReservation(cwd, 'plain-env-request')!.recovery_id;
      const plain = JSON.parse(readFileSync(absPath(cwd, TeamPaths.recoveryIntent('recovery-team', plainRecoveryId)), 'utf8')) as Record<string, unknown>;
      expect(plain).toMatchObject({ worker_name: 'worker-2' });
      expect(plain).not.toHaveProperty('caller_env');
    } finally {
      if (previousHeld === undefined) delete process.env[heldName];
      else process.env[heldName] = previousHeld;
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('recover-worker client window', () => {
  const TEAM = 'recovery-team';
  const REMOTE_WORKER_ID = 'recovery-team-worker-1-0123456789abcdef';

  function seedTeamWithWorker(cwd: string, remote: boolean): void {
    seedV2Team(cwd, TEAM);
    writeFileSync(absPath(cwd, TeamPaths.config(TEAM)), JSON.stringify(validV2Config(TEAM, {
      worker_count: 1,
      workers: [{
        name: 'worker-1',
        index: 1,
        role: 'executor',
        worker_cli: 'claude',
        ...(remote ? { remote: { host: 'build', workspace: '/srv/app', worker_id: REMOTE_WORKER_ID } } : {}),
      }],
    })));
  }

  it.each([
    { remote: false, requested: 200_000, expected: 200_000 },
    { remote: true, requested: 200_000, expected: 480_000 },
    { remote: true, requested: 180_000, expected: 480_000 },
  ])('gives a remote worker 480 s and a local worker its requested window (remote: $remote, requested: $requested)', async ({ remote, requested, expected }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-window-'));
    try {
      seedTeamWithWorker(cwd, remote);
      const dispatch = vi.fn(async (input: RecoverDeadWorkerOwnerInput) => publishSuccess(input.cwd, input.requestId));
      const client = createRecoveryOwnerClient(dispatch, { pollIntervalMs: 10 });

      await expect(client.recoverDeadWorker({ teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'window-request',
        instanceId: INSTANCE_ID, timeoutMs: requested })).resolves.toMatchObject({ outcome: 'recovered' });
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: expected }));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps the window the caller sets for a remote worker', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-window-caller-'));
    try {
      seedTeamWithWorker(cwd, true);
      // Dispatch runs after an awaited instance check and the window is wall-clock time, so the
      // outcome may be a timeout. The assertion therefore waits for the dispatch call itself.
      let onDispatch!: () => void;
      const dispatched = new Promise<void>(resolve => { onDispatch = () => resolve(); });
      const dispatch = vi.fn(async (input: RecoverDeadWorkerOwnerInput) => {
        const result = publishSuccess(input.cwd, input.requestId);
        onDispatch();
        return result;
      });
      const client = createRecoveryOwnerClient(dispatch, { minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });

      await Promise.all([
        dispatched,
        client.recoverDeadWorker({ teamName: TEAM, cwd, workerName: 'worker-1', requestId: 'caller-window-request',
          instanceId: INSTANCE_ID, timeoutMs: 200_000 }),
      ]);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 100 }));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('recovery owner bootstrap candidates', () => {
  it('retries the same canonical request with a second child after the first candidate dies pre-epoch', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-candidates-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'candidate-retry-request';
      const recoveryId = 'candidate-retry-recovery';
      const payload = { operation: 'recover-worker' as const,
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: INSTANCE_ID };
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
      const intentPath = absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId));
      mkdirSync(join(intentPath, '..'), { recursive: true });
      writeFileSync(intentPath, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
        recovery_id: recoveryId, operation: payload.operation, workspace_hash: payload.workspaceHash,
        payload_hash: canonicalRecoveryPayloadHash(payload), team_name: teamName, worker_name: 'worker-1',
        instance_id: INSTANCE_ID,
        created_at: new Date().toISOString() }));
      const baseInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID };
      const deadCandidateStartIdentity = hostValidDeadProcessStartIdentity(2_147_483_647);
      await recoveryOwnerBootstrapTestHooks.publishCandidate(baseInput, recoveryId, 1, 'dead-child',
        2_147_483_647, deadCandidateStartIdentity, null);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(baseInput, recoveryId, 1, null)).toBe(false);
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();

      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      const input: RecoverDeadWorkerOwnerInput = { ...baseInput, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: processStartedAt!,
        nonce: 'successor-child', recoveryId,
      } };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(baseInput, recoveryId, 1, 'successor-child',
        process.pid, processStartedAt!, null);
      await expect(prepareRecoveryOwnerBootstrap(input)).resolves.toBeUndefined();
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();
      const bound = JSON.parse(readFileSync(configPath, 'utf8')) as { active_recovery?: { request_id: string }; runtime_owner_epoch?: { nonce: string } };
      expect(bound.runtime_owner_epoch?.nonce).toBe('successor-child');
      expect(bound.active_recovery?.request_id).toBe(requestId);

      await expect(executeRecoverDeadWorkerV2Owner(input)).resolves.toMatchObject({ outcome: 'failed', error: 'worker_not_found' });
      expect(readRecoveryOutcome(cwd, requestId)).toMatchObject({ kind: 'final', result: { error: 'worker_not_found' } });
      const finalized = JSON.parse(readFileSync(configPath, 'utf8')) as { active_recovery?: unknown; last_recovery?: { request_id: string } };
      expect(finalized.active_recovery).toBeUndefined();
      expect(finalized.last_recovery?.request_id).toBe(requestId);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails a bootstrap recovery past the owner deadline before its first attempt touches the worker', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-deadline-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'bootstrap-deadline-request';
      const recoveryId = 'bootstrap-deadline-recovery';
      const payload = { operation: 'recover-worker' as const,
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: INSTANCE_ID };
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
      const intentPath = absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId));
      mkdirSync(join(intentPath, '..'), { recursive: true });
      writeFileSync(intentPath, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
        recovery_id: recoveryId, operation: payload.operation, workspace_hash: payload.workspaceHash,
        payload_hash: canonicalRecoveryPayloadHash(payload), team_name: teamName, worker_name: 'worker-1',
        instance_id: INSTANCE_ID, created_at: new Date(Date.now() - 301_000).toISOString() }));
      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      const baseInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID };
      const input: RecoverDeadWorkerOwnerInput = { ...baseInput, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: processStartedAt!,
        nonce: 'deadline-child', recoveryId,
      } };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(baseInput, recoveryId, 1, 'deadline-child',
        process.pid, processStartedAt!, null);
      await expect(prepareRecoveryOwnerBootstrap(input)).resolves.toBeUndefined();

      // Without the deadline this attempt reaches the worker lookup and fails
      // with worker_not_found; past it, the owner stops before that.
      await expect(executeRecoverDeadWorkerV2Owner(input)).resolves.toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(readRecoveryOutcome(cwd, requestId)).toMatchObject({ kind: 'final', outcome: 'failed',
        error: { code: 'recovery_request_timeout' } });
      const finalized = JSON.parse(readFileSync(configPath, 'utf8')) as { active_recovery?: unknown; last_recovery?: { request_id: string; phase: string } };
      expect(finalized.active_recovery).toBeUndefined();
      expect(finalized.last_recovery).toMatchObject({ request_id: requestId, phase: 'failed' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('lets a bootstrap successor publish a timeout final its predecessor saved to config but did not publish', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-saved-timeout-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'saved-timeout-request';
      const recoveryId = 'saved-timeout-recovery';
      const payload = { operation: 'recover-worker' as const,
        workspaceHash: createHash('sha256').update(cwd).digest('hex'), teamName, workerName: 'worker-1', instanceId: INSTANCE_ID };
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      reserveRecoveryRequest(cwd, requestId, payload, recoveryId);
      const intentPath = absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId));
      mkdirSync(join(intentPath, '..'), { recursive: true });
      writeFileSync(intentPath, JSON.stringify({ schema_version: 1, kind: 'recover-worker', request_id: requestId,
        recovery_id: recoveryId, operation: payload.operation, workspace_hash: payload.workspaceHash,
        payload_hash: canonicalRecoveryPayloadHash(payload), team_name: teamName, worker_name: 'worker-1',
        instance_id: INSTANCE_ID, created_at: new Date(Date.now() - 301_000).toISOString() }));
      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      const baseInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(baseInput, recoveryId, 1, 'first-child',
        process.pid, processStartedAt!, null);
      await prepareRecoveryOwnerBootstrap({ ...baseInput, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: processStartedAt!,
        nonce: 'first-child', recoveryId,
      } });
      // The first owner decides the timeout and dies right after the config save.
      await finalizeRecoveryOwnerResult(baseInput, recoveryId, { outcome: 'failed', committed: false,
        error: 'recovery_request_timeout', message: 'Recovery owner deadline exceeded: no attempt finished within 300000 ms of admission.',
        requestId, recoveryId, teamName, workerName: 'worker-1', updatedAt: new Date().toISOString() }, {
        readRevisionedConfig: readRevisionedTeamConfig,
        saveConfigAtRevision: saveTeamConfigAtRevision,
        publishFinal: () => { throw new Error('owner died'); },
      });
      const saved = JSON.parse(readFileSync(configPath, 'utf8')) as { active_recovery?: unknown; last_recovery?: { phase: string } };
      expect(saved.active_recovery).toBeUndefined();
      expect(saved.last_recovery?.phase).toBe('failed');
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();

      let now = 0;
      await expect(prepareRecoveryOwnerBootstrap({ ...baseInput, bootstrap: {
        expectedEpoch: 2, predecessorEpoch: 1, predecessorNonce: 'first-child', predecessorPid: process.pid,
        predecessorProcessStartedAt: processStartedAt!, pid: process.pid, processStartedAt: processStartedAt!,
        nonce: 'second-child', recoveryId,
      } }, { timeoutMs: 1_000, now: () => now, sleep: async delayMs => { now += delayMs; } })).resolves.toBeUndefined();
      expect(readRecoveryOutcome(cwd, requestId)).toMatchObject({ kind: 'final', outcome: 'failed',
        error: { code: 'recovery_request_timeout' } });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('times out missing bootstrap evidence without publishing owner, config, effects, or a final result', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-timeout-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'missing-candidate-request';
      const recoveryId = 'missing-candidate-recovery';
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      seedBootstrapRecoveryRequest(cwd, teamName, requestId, recoveryId);
      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      let now = 0;
      let sleepCalls = 0;
      const input: RecoverDeadWorkerOwnerInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: processStartedAt!, nonce: 'missing-child', recoveryId,
      } };

      await expect(prepareRecoveryOwnerBootstrap(input, {
        timeoutMs: Number.MAX_SAFE_INTEGER,
        now: () => now,
        sleep: async delayMs => { sleepCalls++; now += delayMs; },
      })).rejects.toThrow('runtime_owner_bootstrap_fence_lost');
      expect(sleepCalls).toBe(40);

      const config = JSON.parse(readFileSync(configPath, 'utf8')) as { runtime_owner_epoch?: unknown; active_recovery?: unknown };
      expect(config.runtime_owner_epoch).toBeUndefined();
      expect(config.active_recovery).toBeUndefined();
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('cancels bootstrap evidence waiting without publishing owner, config, effects, or a final result', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-abort-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'aborted-candidate-request';
      const recoveryId = 'aborted-candidate-recovery';
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      seedBootstrapRecoveryRequest(cwd, teamName, requestId, recoveryId);
      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      const controller = new AbortController();
      const input: RecoverDeadWorkerOwnerInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID, bootstrap: {
        expectedEpoch: 1, predecessorEpoch: 0, predecessorNonce: null, predecessorPid: null,
        predecessorProcessStartedAt: null, pid: process.pid, processStartedAt: processStartedAt!, nonce: 'aborted-child', recoveryId,
      } };

      await expect(prepareRecoveryOwnerBootstrap(input, {
        signal: controller.signal,
        sleep: async () => { controller.abort(); },
      })).rejects.toThrow('runtime_owner_bootstrap_fence_lost');

      const config = JSON.parse(readFileSync(configPath, 'utf8')) as { runtime_owner_epoch?: unknown; active_recovery?: unknown };
      expect(config.runtime_owner_epoch).toBeUndefined();
      expect(config.active_recovery).toBeUndefined();
      expect(readRecoveryOutcome(cwd, requestId)).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  // A successor whose recovery requeued an adopted task from the adoption checkpoint, before or after the
  // replacement adopted the requeue. The sidecar's adopted_from keeps the adoption that selected the checkpoint
  // (adopting the requeue overwrites recovery_adoption); without it, or with a claim of its own, it fails closed.
  it.each([
    ['accepts a pending requeue of an adopted task from the adoption checkpoint', false, 'none', true],
    ['rejects a pending requeue once the adoption record that selected the checkpoint is gone', false, 'drop-adoption', false],
    ['rejects a pending requeue whose sidecar lacks adopted_from', false, 'drop-adopted-from', false],
    ['accepts an adopted requeue of an adopted task from the adoption checkpoint', true, 'none', true],
    ['rejects an adopted requeue whose sidecar lacks adopted_from', true, 'drop-adopted-from', false],
    ['rejects an adopted requeue whose adopted_from names another claim than the checkpoint', true, 'claim-hash', false],
    ['rejects an adopted requeue whose adopted_from names another task version than the checkpoint', true, 'task-version', false],
    ['rejects an adopted requeue whose requeued claim holds a checkpoint of its own', true, 'own-checkpoint', false],
  ] as const)('%s', async (_name, adopt, tamper, accepted) => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-adopted-checkpoint-'));
    try {
      const teamName = 'recovery-team';
      const requestId = 'adopted-checkpoint-request';
      const recoveryId = 'adopted-checkpoint-recovery';
      const configPath = absPath(cwd, TeamPaths.config(teamName));
      mkdirSync(join(configPath, '..'), { recursive: true });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName)));
      seedInstanceReservation(cwd, teamName);
      seedBootstrapRecoveryRequest(cwd, teamName, requestId, recoveryId);
      const deadStartedAt = hostValidDeadProcessStartIdentity(process.pid);
      const deadOwner = publishOwnerEpoch(cwd, teamName, 1, { pid: process.pid, processStartedAt: deadStartedAt, nonce: 'dead-owner' });

      // The original claim checkpointed; an earlier recovery adopted the task under a new claim that has not.
      const taskPath = absPath(cwd, TeamPaths.taskFile(teamName, '1'));
      mkdirSync(join(taskPath, '..'), { recursive: true });
      const original = { id: '1', subject: 'adopted task', description: 'resumes from a checkpoint', status: 'in_progress',
        owner: 'worker-1', version: 1, blocked_by: [], created_at: new Date().toISOString(),
        claim: { owner: 'worker-1', token: 'original-claim', leased_until: '2099-01-01T00:00:00.000Z' } };
      writeFileSync(taskPath, JSON.stringify(original));
      const published = await teamPublishTaskRecoveryCheckpoint({ teamName, taskId: '1', workerName: 'worker-1', taskVersion: 1,
        claimToken: 'original-claim', sequence: 1, resumePayload: { cursor: 1 }, updatedAt: new Date().toISOString() }, cwd);
      if (!published.ok) throw new Error('checkpoint publish failed');
      const adopted = { ...original, version: 3,
        claim: { owner: 'worker-1', token: 'adopted-claim', leased_until: '2099-01-01T00:00:00.000Z' },
        recovery_adoption: { recovery_id: 'earlier-recovery', request_id: 'earlier-request', continuation_sequence: 1,
          checkpoint_path: published.path, checkpoint_hash: published.checkpoint.resume_payload_hash,
          replacement_worker: 'worker-1', replacement_generation: 1, adopted_at: new Date().toISOString() } };
      writeFileSync(taskPath, JSON.stringify(adopted));

      // The dead owner requeued it for this recovery (through the adoption fallback), then died before finalizing.
      const attemptPath = absPath(cwd, TeamPaths.recoveryAttempt(teamName, recoveryId));
      mkdirSync(join(attemptPath, '..'), { recursive: true });
      writeFileSync(attemptPath, JSON.stringify({ schema_version: 1, request_id: requestId, recovery_id: recoveryId,
        worker_name: 'worker-1', replacement_generation: 1, adoption_token: 'adoption-token', created_at: new Date().toISOString() }));
      await expect(teamRequeueRecoveredTask(teamName, cwd, { recoveryId, requestId, taskId: '1', replacementWorker: 'worker-1',
        replacementGeneration: 1, adoptionTokenHash: createHash('sha256').update('adoption-token').digest('hex') }))
        .resolves.toMatchObject({ ok: true, reservation: { checkpoint_path: published.path } });
      writeFileSync(configPath, JSON.stringify(validV2Config(teamName, { lifecycle_state: 'active', runtime_owner_epoch: deadOwner,
        active_recovery: { request_id: requestId, recovery_id: recoveryId, worker_name: 'worker-1', owner_epoch: 1,
          owner_nonce: 'dead-owner', phase: 'reserved', state_revision: 1,
          created_at: new Date().toISOString(), updated_at: new Date().toISOString() } })));

      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      const baseInput = { teamName, cwd, workerName: 'worker-1', requestId, instanceId: INSTANCE_ID };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(baseInput, recoveryId, 2, 'successor-child',
        process.pid, processStartedAt!, deadOwner);
      const input: RecoverDeadWorkerOwnerInput = { ...baseInput, bootstrap: {
        expectedEpoch: 2, predecessorEpoch: 1, predecessorNonce: 'dead-owner', predecessorPid: process.pid,
        predecessorProcessStartedAt: deadStartedAt, pid: process.pid, processStartedAt: processStartedAt!,
        nonce: 'successor-child', recoveryId,
      } };

      const sidecarPath = absPath(cwd, TeamPaths.taskRecoverySidecar(teamName, recoveryId, '1'));
      const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Record<string, unknown>;
      expect(sidecar.adopted_from).toEqual({ recovery_id: 'earlier-recovery', continuation_sequence: 1,
        checkpoint_path: published.path, checkpoint_hash: published.checkpoint.resume_payload_hash,
        claim_token_hash: createHash('sha256').update('original-claim').digest('hex'), task_version: 1 });
      if (adopt) {
        const adoptedResults = await teamAdoptRecoveryReservations(teamName, cwd, ['1'], 'worker-1',
          { recoveryId, requestId, replacementGeneration: 1, adoptionToken: 'adoption-token' });
        expect(adoptedResults).toMatchObject([{ ok: true, replayed: false, task: { version: 5, recovery_adoption: { recovery_id: recoveryId } } }]);
      }
      if (tamper === 'drop-adoption') {
        const reserved = JSON.parse(readFileSync(taskPath, 'utf8')) as Record<string, unknown>;
        writeFileSync(taskPath, JSON.stringify({ ...reserved, recovery_adoption: undefined }));
      } else if (tamper === 'drop-adopted-from') {
        writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, adopted_from: undefined }));
      } else if (tamper === 'claim-hash' || tamper === 'task-version') {
        const adoptedFrom = sidecar.adopted_from as Record<string, unknown>;
        writeFileSync(sidecarPath, JSON.stringify({ ...sidecar, adopted_from: tamper === 'claim-hash'
          ? { ...adoptedFrom, claim_token_hash: createHash('sha256').update('adopted-claim').digest('hex') }
          : { ...adoptedFrom, task_version: 3 } }));
      } else if (tamper === 'own-checkpoint') {
        const ownPath = absPath(cwd, TeamPaths.checkpoint(teamName, '1', createHash('sha256').update('adopted-claim').digest('hex'), 2));
        mkdirSync(join(ownPath, '..'), { recursive: true });
        writeFileSync(ownPath, JSON.stringify({ ...published.checkpoint, sequence: 2, task_version: 3, claim_token: 'adopted-claim' }));
      }
      if (!accepted) {
        await expect(prepareRecoveryOwnerBootstrap(input, { timeoutMs: 0 })).rejects.toThrow('runtime_owner_bootstrap_fence_lost');
        return;
      }

      await expect(prepareRecoveryOwnerBootstrap(input, { timeoutMs: 0 })).resolves.toBeUndefined();
      const bound = JSON.parse(readFileSync(configPath, 'utf8')) as { runtime_owner_epoch?: { nonce: string }; active_recovery?: { owner_epoch: number } };
      expect(bound.runtime_owner_epoch?.nonce).toBe('successor-child');
      expect(bound.active_recovery?.owner_epoch).toBe(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails closed when a same-epoch bootstrap candidate sibling is malformed', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-malformed-'));
    try {
      const input = { teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'candidate-malformed-request', instanceId: INSTANCE_ID };
      const path = absPath(cwd, TeamPaths.recoveryOwnerBootstrapCandidate(input.teamName, 1, 'malformed-child'));
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, '{ malformed');
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(input, 'candidate-malformed-recovery', 1, null)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('does not let a dead bootstrap candidate of another request block the same epoch', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-other-request-'));
    try {
      const teamName = 'recovery-team';
      const first = { teamName, cwd, workerName: 'worker-1', requestId: 'other-request-first', instanceId: INSTANCE_ID };
      const second = { teamName, cwd, workerName: 'worker-2', requestId: 'other-request-second', instanceId: INSTANCE_ID };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(first, 'other-request-first-recovery', 1, 'dead-first-child',
        2_147_483_647, hostValidDeadProcessStartIdentity(2_147_483_647), null);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(second, 'other-request-second-recovery', 1, null)).toBe(false);

      const processStartedAt = currentProcessStartIdentity();
      expect(processStartedAt).toBeTruthy();
      await recoveryOwnerBootstrapTestHooks.publishCandidate(first, 'other-request-first-recovery', 1, 'live-first-child',
        process.pid, processStartedAt!, null);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(second, 'other-request-second-recovery', 1, null)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps a dead bootstrap candidate of the same request blocking when its recovery or worker differs', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-same-request-'));
    try {
      const input = { teamName: 'recovery-team', cwd, workerName: 'worker-1', requestId: 'same-request', instanceId: INSTANCE_ID };
      await recoveryOwnerBootstrapTestHooks.publishCandidate(input, 'same-request-recovery-1', 1, 'dead-same-child',
        2_147_483_647, hostValidDeadProcessStartIdentity(2_147_483_647), null);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(input, 'same-request-recovery-1', 1, null)).toBe(false);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(input, 'same-request-recovery-2', 1, null)).toBe(true);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate({ ...input, workerName: 'worker-2' },
        'same-request-recovery-1', 1, null)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps a dead bootstrap candidate of another request blocking when it fails its own checks', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'runtime-owner-bootstrap-own-checks-'));
    try {
      const teamName = 'recovery-team';
      const first = { teamName, cwd, workerName: 'worker-1', requestId: 'checks-first', instanceId: INSTANCE_ID };
      const second = { teamName, cwd, workerName: 'worker-2', requestId: 'checks-second', instanceId: INSTANCE_ID };
      const deadPid = 2_147_483_647;
      const deadStart = hostValidDeadProcessStartIdentity(deadPid);
      const otherPredecessor = { epoch: 1, nonce: 'other-predecessor', pid: deadPid, process_started_at: deadStart } as
        Parameters<typeof recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate>[3];

      await recoveryOwnerBootstrapTestHooks.publishCandidate(first, 'checks-first-recovery', 1, 'predecessor-child', deadPid, deadStart, null);
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(second, 'checks-second-recovery', 1, otherPredecessor)).toBe(true);

      await recoveryOwnerBootstrapTestHooks.publishCandidate(first, 'checks-first-recovery', 2, 'tampered-child', deadPid, deadStart, null);
      const tamperedPath = absPath(cwd, TeamPaths.recoveryOwnerBootstrapCandidate(teamName, 2, 'tampered-child'));
      const tampered = JSON.parse(readFileSync(tamperedPath, 'utf8')) as Record<string, unknown>;
      writeFileSync(tamperedPath, JSON.stringify({ ...tampered, payload_hash: 'tampered' }));
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(second, 'checks-second-recovery', 2, null)).toBe(true);

      await recoveryOwnerBootstrapTestHooks.publishCandidate(first, 'checks-first-recovery', 3, 'no-request-child', deadPid, deadStart, null);
      const noRequestPath = absPath(cwd, TeamPaths.recoveryOwnerBootstrapCandidate(teamName, 3, 'no-request-child'));
      const noRequest = JSON.parse(readFileSync(noRequestPath, 'utf8')) as Record<string, unknown>;
      delete noRequest.request_id;
      writeFileSync(noRequestPath, JSON.stringify(noRequest));
      expect(recoveryOwnerBootstrapTestHooks.hasLiveOrUnknownCandidate(second, 'checks-second-recovery', 3, null)).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
