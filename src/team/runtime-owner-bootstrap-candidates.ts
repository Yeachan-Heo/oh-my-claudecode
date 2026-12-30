import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { inspectServiceOwnerGroup, ownerTeamTreePaths } from './runtime-owner-process-tree.js';
import type { RecoverDeadWorkerOwnerInput } from './runtime-owner-client.js';
import { absPath, TeamPaths } from './state-paths.js';
import { isValidTeamInstanceId, type TeamConfig, type TeamInstanceId } from './types.js';
import { readLatestOwnerEpoch } from './team-owner-epoch.js';

function normalizeRecoveryInstanceId(value: unknown): TeamInstanceId {
  if (!isValidTeamInstanceId(value)) throw new Error('invalid_recovery_instance_id');
  return value.toLowerCase();
}

interface RecoveryOwnerBootstrapCandidate {
  schema_version: 1;
  request_id: string;
  recovery_id: string;
  team_name: string;
  worker_name: string;
  instance_id: string;
  expected_epoch: number;
  nonce: string;
  pid: number;
  process_started_at: string;
  predecessor_epoch: number;
  predecessor_nonce: string | null;
  predecessor_pid: number | null;
  predecessor_process_started_at: string | null;
  created_at: string;
  payload_hash: string;
}

function canonicalBootstrapCandidate(value: Omit<RecoveryOwnerBootstrapCandidate, 'payload_hash'>): string {
  return JSON.stringify(value);
}

function recoveryOwnerBootstrapCandidatePath(cwd: string, teamName: string, expectedEpoch: number, nonce: string): string {
  return absPath(cwd, TeamPaths.recoveryOwnerBootstrapCandidate(teamName, expectedEpoch, nonce));
}

async function syncParentDirectory(path: string): Promise<void> {
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

function validateBootstrapCandidate(
  value: unknown,
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  expectedEpoch: number,
  nonce: string,
  pid: number,
  processStartedAt: string,
  predecessor: ReturnType<typeof readLatestOwnerEpoch>,
): value is RecoveryOwnerBootstrapCandidate {
  const candidate = value as Partial<RecoveryOwnerBootstrapCandidate> | null;
  if (!candidate || candidate.schema_version !== 1 || candidate.request_id !== input.requestId
    || candidate.recovery_id !== recoveryId || candidate.team_name !== input.teamName
    || candidate.worker_name !== input.workerName
    || typeof candidate.instance_id !== 'string'
    || candidate.instance_id.toLowerCase() !== normalizeRecoveryInstanceId(input.instanceId)
    || candidate.expected_epoch !== expectedEpoch
    || candidate.nonce !== nonce || candidate.pid !== pid || candidate.process_started_at !== processStartedAt
    || candidate.predecessor_epoch !== (predecessor?.epoch ?? 0)
    || candidate.predecessor_nonce !== (predecessor?.nonce ?? null)
    || candidate.predecessor_pid !== (predecessor?.pid ?? null)
    || candidate.predecessor_process_started_at !== (predecessor?.process_started_at ?? null)
    || typeof candidate.created_at !== 'string' || !Number.isFinite(Date.parse(candidate.created_at))
    || typeof candidate.payload_hash !== 'string') return false;
  const { payload_hash, ...unsigned } = candidate;
  return createHash('sha256').update(canonicalBootstrapCandidate(unsigned as Omit<RecoveryOwnerBootstrapCandidate, 'payload_hash'>)).digest('hex') === payload_hash;
}

export async function publishRecoveryOwnerBootstrapCandidate(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  expectedEpoch: number,
  nonce: string,
  pid: number,
  processStartedAt: string,
  predecessor: ReturnType<typeof readLatestOwnerEpoch>,
): Promise<void> {
  const unsigned = {
    schema_version: 1 as const,
    request_id: input.requestId,
    recovery_id: recoveryId,
    team_name: input.teamName,
    worker_name: input.workerName,
    instance_id: normalizeRecoveryInstanceId(input.instanceId),
    expected_epoch: expectedEpoch,
    nonce,
    pid,
    process_started_at: processStartedAt,
    predecessor_epoch: predecessor?.epoch ?? 0,
    predecessor_nonce: predecessor?.nonce ?? null,
    predecessor_pid: predecessor?.pid ?? null,
    predecessor_process_started_at: predecessor?.process_started_at ?? null,
    created_at: new Date().toISOString(),
  };
  const candidate: RecoveryOwnerBootstrapCandidate = {
    ...unsigned,
    payload_hash: createHash('sha256').update(canonicalBootstrapCandidate(unsigned)).digest('hex'),
  };
  const path = recoveryOwnerBootstrapCandidatePath(input.cwd, input.teamName, expectedEpoch, nonce);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.candidate`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(candidate), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, path);
    const linked = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!validateBootstrapCandidate(linked, input, recoveryId, expectedEpoch, nonce, pid, processStartedAt, predecessor)) {
      throw new Error('runtime_owner_bootstrap_candidate_mismatch');
    }
    await syncParentDirectory(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const linked = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (!validateBootstrapCandidate(linked, input, recoveryId, expectedEpoch, nonce, pid, processStartedAt, predecessor)) {
      throw new Error('runtime_owner_bootstrap_candidate_mismatch');
    }
    await syncParentDirectory(path);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

export function hasLiveOrUnknownBootstrapCandidate(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  expectedEpoch: number,
  predecessor: ReturnType<typeof readLatestOwnerEpoch>,
  teamConfig?: TeamConfig,
): boolean {
  const candidateDirectory = dirname(recoveryOwnerBootstrapCandidatePath(input.cwd, input.teamName, expectedEpoch, 'candidate'));
  const legacyCandidate = join(dirname(candidateDirectory), `${expectedEpoch}.json`);
  if (existsSync(legacyCandidate)) return true;
  let entries: string[];
  try {
    entries = readdirSync(candidateDirectory);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    let value: Partial<RecoveryOwnerBootstrapCandidate> | null;
    try {
      value = JSON.parse(readFileSync(join(candidateDirectory, entry), 'utf8')) as Partial<RecoveryOwnerBootstrapCandidate>;
    } catch {
      return true;
    }
    if (!value || typeof value.nonce !== 'string' || typeof value.pid !== 'number'
      || typeof value.process_started_at !== 'string'
      || typeof value.request_id !== 'string' || typeof value.recovery_id !== 'string'
      || typeof value.worker_name !== 'string') return true;
    // A candidate of this request is checked against the caller's recovery and worker, as before. A candidate
    // of another request is checked against its own request, recovery and worker, so a dead one does not block.
    const ownRequest = value.request_id === input.requestId;
    if (!validateBootstrapCandidate(value,
      ownRequest ? input : { ...input, requestId: value.request_id, workerName: value.worker_name },
      ownRequest ? recoveryId : value.recovery_id,
      expectedEpoch, value.nonce, value.pid, value.process_started_at, predecessor)
      || inspectServiceOwnerGroup(value.pid, value.process_started_at, undefined, ownerTeamTreePaths(input.cwd, teamConfig ?? { name: input.teamName }), input.instanceId).status !== 'stopped') return true;
  }
  return false;
}

/** Narrow white-box hooks for deterministic crash/retry protocol tests. */
export const recoveryOwnerBootstrapTestHooks = {
  publishCandidate: publishRecoveryOwnerBootstrapCandidate,
  hasLiveOrUnknownCandidate: hasLiveOrUnknownBootstrapCandidate,
  spawn: (implementation?: typeof spawn): typeof spawn => {
    recoveryOwnerSpawn = implementation ?? spawn;
    return recoveryOwnerSpawn;
  },
};

export let recoveryOwnerSpawn: typeof spawn = spawn;
