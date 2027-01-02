import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync as createTempDir, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  canonicalRecoveryPayloadHash,
  isMatchingRecoveryFinal,
  readRecoveryOutcome,
  readRecoveryRequestReservation,
  type RecoveryOutcomeFinal,
} from '../recovery-request-store.js';
import { createRecoveryOwnerClient, parseRecoveryIntent, type RecoverDeadWorkerOwnerInput } from '../runtime-owner-client.js';
import { currentProcessStartIdentity, publishOwnerEpoch } from '../team-owner-epoch.js';
import { createTeamInstanceBinding } from '../team-instance.js';
import { absPath, TeamPaths } from '../state-paths.js';
import type { RecoverDeadWorkerV2Failure, RecoverDeadWorkerV2Result } from '../types.js';

const TEAM = 'recovery-team';
const WORKER = 'worker-1';
const INSTANCE_ID = '33333333-3333-4333-8333-333333333333';
const UPDATED_AT = '2026-12-31T00:00:00.000Z';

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

function validV2Config(): Record<string, unknown> {
  return {
    name: TEAM,
    instance_id: INSTANCE_ID,
    task: 'recovery conversation request',
    agent_type: 'claude',
    worker_launch_mode: 'interactive',
    worker_count: 0,
    max_workers: 20,
    workers: [],
    created_at: new Date().toISOString(),
    tmux_session: `${TEAM}:0`,
    next_task_id: 1,
    state_revision: 1,
  };
}

function seedInstanceReservation(cwd: string): void {
  const binding = createTeamInstanceBinding({ teamName: TEAM, cwd, instanceId: INSTANCE_ID });
  const reservationPath = absPath(cwd, TeamPaths.teamInstanceReservation(binding.workspace_hash, TEAM));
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
    lifecycle_lock_path: absPath(cwd, TeamPaths.recoveryLifecycleLock(binding.workspace_hash, TEAM)),
    created_at: now,
    updated_at: now,
  }));
}

function seedV2Team(cwd: string): void {
  const configPath = absPath(cwd, TeamPaths.config(TEAM));
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, JSON.stringify(validV2Config()));
  writeFileSync(absPath(cwd, TeamPaths.manifest(TEAM)), JSON.stringify({ schema_version: 2, instance_id: INSTANCE_ID }));
  seedInstanceReservation(cwd);
}

/** A fresh v2 team under its own root; the root doubles as HOME so lock and state paths stay inside it. */
function createTeamRoot(): string {
  const root = createTempDir(join(tmpdir(), 'recovery-conversation-request-'));
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  delete process.env.OMC_STATE_DIR;
  seedV2Team(root);
  return root;
}

/** The owner never settles, so each admitted request stays pending and its reservation stays in flight. */
function admissionClient() {
  const dispatch = vi.fn(() => new Promise<RecoverDeadWorkerV2Result>(() => undefined));
  return createRecoveryOwnerClient(dispatch, { persistentOwnerBootstrap: false, minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
}

function recoveryRequest(cwd: string, requestId: string, resumeConversation?: boolean) {
  return {
    teamName: TEAM,
    cwd,
    workerName: WORKER,
    requestId,
    instanceId: INSTANCE_ID,
    timeoutMs: 100,
    ...(resumeConversation === undefined ? {} : { resumeConversation }),
  };
}

function admit(cwd: string, requestId: string, resumeConversation?: boolean): Promise<RecoverDeadWorkerV2Result> {
  return admissionClient().recoverDeadWorker(recoveryRequest(cwd, requestId, resumeConversation));
}

function intentPath(cwd: string, recoveryId: string): string {
  return absPath(cwd, TeamPaths.recoveryIntent(TEAM, recoveryId));
}

/** Publishes the owner epoch of a process that has already exited, so the owner is dead. */
function publishDeadOwner(cwd: string): void {
  const exited = spawnSync(process.execPath, ['-e', '']);
  publishOwnerEpoch(cwd, TEAM, 1, { pid: exited.pid, processStartedAt: currentProcessStartIdentity()!, nonce: 'dead-owner' });
}

/** A persistent-bootstrap client whose owner bootstrap is observed instead of spawning a runtime owner. */
function bootstrapClient(bootstrapOwner: (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => Promise<boolean>) {
  return createRecoveryOwnerClient(vi.fn(), { persistentOwnerBootstrap: true, bootstrapOwner,
    minTimeoutMs: 100, maxTimeoutMs: 100, pollIntervalMs: 10 });
}

function expectedPayloadHash(cwd: string): string {
  return canonicalRecoveryPayloadHash({
    operation: 'recover-worker',
    workspaceHash: createHash('sha256').update(cwd).digest('hex'),
    teamName: TEAM,
    workerName: WORKER,
    instanceId: INSTANCE_ID,
  });
}

describe('recovery conversation request flag', () => {
  it('writes resume_conversation only for resuming requests and leaves payload_hash unchanged', async () => {
    const plainCwd = createTeamRoot();
    try {
      const plain = await admit(plainCwd, 'plain-request');
      expect(plain).toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(JSON.parse(readFileSync(intentPath(plainCwd, plain.recoveryId), 'utf8'))).not.toHaveProperty('resume_conversation');
      expect(parseRecoveryIntent(readFileSync(intentPath(plainCwd, plain.recoveryId), 'utf8')).payload_hash)
        .toBe(expectedPayloadHash(plainCwd));
    } finally {
      rmSync(plainCwd, { recursive: true, force: true });
    }

    const resumeCwd = createTeamRoot();
    try {
      const resumed = await admit(resumeCwd, 'resume-request', true);
      expect(resumed).toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout' });
      expect(JSON.parse(readFileSync(intentPath(resumeCwd, resumed.recoveryId), 'utf8'))).toHaveProperty('resume_conversation', true);
      expect(parseRecoveryIntent(readFileSync(intentPath(resumeCwd, resumed.recoveryId), 'utf8')).payload_hash)
        .toBe(expectedPayloadHash(resumeCwd));
    } finally {
      rmSync(resumeCwd, { recursive: true, force: true });
    }
  });

  it('reads an intent with the flag as true and an intent without it as not resuming', async () => {
    const cwd = createTeamRoot();
    try {
      const resumed = await admit(cwd, 'read-resume-request', true);
      const raw = JSON.parse(readFileSync(intentPath(cwd, resumed.recoveryId), 'utf8'));

      expect(parseRecoveryIntent(JSON.stringify(raw)).resume_conversation).toBe(true);
      delete raw.resume_conversation;
      expect(parseRecoveryIntent(JSON.stringify(raw)).resume_conversation).toBeUndefined();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['false', false],
    ['the string "true"', 'true'],
    ['null', null],
  ])('rejects resume_conversation set to %s', async (_name, value) => {
    const cwd = createTeamRoot();
    try {
      const resumed = await admit(cwd, 'malformed-flag-request', true);
      const raw = JSON.parse(readFileSync(intentPath(cwd, resumed.recoveryId), 'utf8'));
      raw.resume_conversation = value;

      expect(() => parseRecoveryIntent(JSON.stringify(raw))).toThrow('invalid_persisted_state');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('answers a plain request during an identical resume request with team_mutation_busy, without a reservation', async () => {
    const cwd = createTeamRoot();
    try {
      const resumed = await admit(cwd, 'in-flight-resume', true);
      const plain = await admit(cwd, 'joining-plain');

      expect(plain).toMatchObject({
        outcome: 'failed', committed: false, error: 'team_mutation_busy',
        requestId: 'joining-plain', recoveryId: resumed.recoveryId,
      });
      expect(readRecoveryRequestReservation(cwd, 'joining-plain')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('answers a resume request during an identical plain request with team_mutation_busy, without a reservation', async () => {
    const cwd = createTeamRoot();
    try {
      const plain = await admit(cwd, 'in-flight-plain');
      const resumed = await admit(cwd, 'joining-resume', true);

      expect(resumed).toMatchObject({
        outcome: 'failed', committed: false, error: 'team_mutation_busy',
        requestId: 'joining-resume', recoveryId: plain.recoveryId,
      });
      expect(readRecoveryRequestReservation(cwd, 'joining-resume')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['plain', undefined],
    ['resuming', true],
  ])('joins an identical %s request that is in flight', async (_name, resumeConversation) => {
    const cwd = createTeamRoot();
    try {
      const first = await admit(cwd, 'in-flight-request', resumeConversation);
      const joined = await admit(cwd, 'joined-request', resumeConversation);

      expect(joined).toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout', recoveryId: first.recoveryId });
      expect(readRecoveryRequestReservation(cwd, 'joined-request')).toMatchObject({ kind: 'alias', recovery_id: first.recoveryId });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ['another request', 'joining-resume'],
    ['the same request retried', 'in-flight-plain'],
  ])('joins an in-flight plain request whose intent is missing, for %s asking to resume', async (_name, requestId) => {
    const cwd = createTeamRoot();
    try {
      const plain = await admit(cwd, 'in-flight-plain');
      // The process stopped between reserving the request and publishing its intent.
      rmSync(intentPath(cwd, plain.recoveryId));

      const resumed = await admit(cwd, requestId, true);

      expect(resumed).toMatchObject({ outcome: 'failed', error: 'recovery_request_timeout', recoveryId: plain.recoveryId });
      expect(parseRecoveryIntent(readFileSync(intentPath(cwd, plain.recoveryId), 'utf8')))
        .toMatchObject({ request_id: 'in-flight-plain', resume_conversation: true });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('raises a dead owner for the intent in flight, then answers a different mode with team_mutation_busy', async () => {
    const cwd = createTeamRoot();
    try {
      publishDeadOwner(cwd);
      const bootstrapOwner = vi.fn(async (_input: RecoverDeadWorkerOwnerInput, _priorEpoch: number | null) => false);
      const client = bootstrapClient(bootstrapOwner);
      const resumed = await client.recoverDeadWorker(recoveryRequest(cwd, 'in-flight-resume', true));
      bootstrapOwner.mockClear();

      const plain = await client.recoverDeadWorker(recoveryRequest(cwd, 'joining-plain'));

      expect(plain).toMatchObject({
        outcome: 'failed', committed: false, error: 'team_mutation_busy',
        requestId: 'joining-plain', recoveryId: resumed.recoveryId,
      });
      expect(bootstrapOwner).toHaveBeenCalledTimes(1);
      expect(bootstrapOwner.mock.calls[0][0]).toMatchObject({
        requestId: 'in-flight-resume', workerName: WORKER, resumeConversation: true,
      });
      expect(parseRecoveryIntent(readFileSync(intentPath(cwd, resumed.recoveryId), 'utf8')).resume_conversation).toBe(true);
      expect(readRecoveryRequestReservation(cwd, 'joining-plain')).toBeNull();
      expect(readRecoveryOutcome(cwd, 'joining-plain')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('answers a different mode with team_mutation_busy and no bootstrap while the owner is live', async () => {
    const cwd = createTeamRoot();
    try {
      publishOwnerEpoch(cwd, TEAM, 1, { nonce: 'live-owner' });
      const bootstrapOwner = vi.fn(async (_input: RecoverDeadWorkerOwnerInput, _priorEpoch: number | null) => false);
      const client = bootstrapClient(bootstrapOwner);
      const resumed = await client.recoverDeadWorker(recoveryRequest(cwd, 'in-flight-resume', true));

      const plain = await client.recoverDeadWorker(recoveryRequest(cwd, 'joining-plain'));

      expect(plain).toMatchObject({
        outcome: 'failed', committed: false, error: 'team_mutation_busy',
        requestId: 'joining-plain', recoveryId: resumed.recoveryId,
      });
      expect(bootstrapOwner).not.toHaveBeenCalled();
      expect(readRecoveryRequestReservation(cwd, 'joining-plain')).toBeNull();
      expect(readRecoveryOutcome(cwd, 'joining-plain')).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('keeps the recovery conversation decision under the recovery directory', () => {
    expect(TeamPaths.recoveryConversation(TEAM, 'recovery-1'))
      .toBe('.omc/state/team/recovery-team/recovery/conversations/recovery-1.json');
  });
});

function failedFinal(conversation: unknown, reason: unknown, missingEnvNames?: unknown): RecoveryOutcomeFinal {
  const result = {
    outcome: 'failed',
    committed: false,
    error: 'worker_startup_not_ready',
    message: 'conversation_resume_failed',
    requestId: 'request-final',
    recoveryId: 'recovery-final',
    teamName: TEAM,
    workerName: WORKER,
    updatedAt: UPDATED_AT,
    ...(conversation === undefined ? {} : { conversation }),
    ...(reason === undefined ? {} : { conversation_reason: reason }),
    ...(missingEnvNames === undefined ? {} : { missing_env_names: missingEnvNames }),
  } as unknown as RecoverDeadWorkerV2Failure;
  return {
    schema_version: 1,
    kind: 'final',
    request_id: 'request-final',
    recovery_id: 'recovery-final',
    team_name: TEAM,
    worker_name: WORKER,
    outcome: 'failed',
    result,
    error: { code: 'worker_startup_not_ready', message: 'conversation_resume_failed', commit_uncertain: false },
    continuation: 'none',
    adoption: 'not_started',
    services: 'terminal_degraded',
    manifest: 'repair_required',
    completed_at: UPDATED_AT,
    expires_at: '2099-01-01T00:00:00.000Z',
  };
}

describe('recovery result conversation fields', () => {
  it.each([
    ['absent, as in results written before the field existed', undefined, undefined, true],
    ['resumed', 'resumed', undefined, true],
    ['fresh with a reason', 'fresh', 'transcript_missing', true],
    ['unknown mode', 'continued', undefined, false],
    ['reason that is not text', 'fresh', 7, false],
  ])('validates a failure result with conversation fields: %s', (_name, conversation, reason, valid) => {
    expect(isMatchingRecoveryFinal(failedFinal(conversation, reason), { requestId: 'request-final' })).toBe(valid);
  });

  it.each([
    ['absent, as in results written before the field existed', undefined, true],
    ['launch variable names', ['OMC_TEST_HELD_VALUE'], true],
    ['a name that is not a variable name', ['not-a-name'], false],
    ['a list that holds a value instead of a name', ['held value 3c9e'], false],
    ['a name that is not text', [7], false],
    ['a field that is not a list', 'OMC_TEST_HELD_VALUE', false],
  ])('validates a failure result with missing variable names: %s', (_name, missingEnvNames, valid) => {
    expect(isMatchingRecoveryFinal(failedFinal(undefined, undefined, missingEnvNames), { requestId: 'request-final' })).toBe(valid);
  });
});
