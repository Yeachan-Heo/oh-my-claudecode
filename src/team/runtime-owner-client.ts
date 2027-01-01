import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';


import {
  aliasActiveRecoveryRequest,
  canonicalRecoveryPayloadHash,
  isMatchingRecoveryFinal,
  readRecoveryOutcome,
  readRecoveryFinalState,
  readRecoveryRequestReservation,
  reserveRecoveryRequest,
  writeRecoveryFinal,
  type RecoveryRequestPayload,
  type RecoveryRequestReservation,
} from './recovery-request-store.js';
import { absPath, TeamPaths } from './state-paths.js';
import { assertTeamInstanceUnderLock, createTeamInstanceBinding, withTeamInstanceLifecycleLock } from './team-instance.js';
import {
  checkOwnerFence,
  currentProcessStartIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
  readLatestOwnerEpoch,
} from './team-owner-epoch.js';
import { isValidTeamInstanceId, type RecoverDeadWorkerV2Failure, type RecoverDeadWorkerV2Result, type TeamInstanceId } from './types.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import { readRevisionedTeamConfig, validateLegacyTeamConfig } from './monitor.js';

const MIN_RECOVERY_TIMEOUT_MS = 180_000;
const MAX_RECOVERY_TIMEOUT_MS = 300_000;
/**
 * Client wait for recovering a remote worker. It covers the host phases (state, sync, start of the panel, work evidence and
 * connection). A bundle download can take longer; the owner then still saves its result, which is read back later.
 */
const REMOTE_RECOVERY_TIMEOUT_MS = 480_000;

export interface RecoveryOwnerBootstrap {
  expectedEpoch: number;
  predecessorEpoch: number;
  predecessorNonce: string | null;
  predecessorPid: number | null;
  predecessorProcessStartedAt: string | null;
  pid: number;
  processStartedAt: string;
  nonce: string;
  recoveryId: string;
}


export interface RecoverDeadWorkerOwnerInput {
  teamName: string;
  cwd: string;
  workerName: string;
  requestId: string;
  instanceId: string;
  timeoutMs?: number;
  /** Re-open the worker's provider conversation when it was recorded; absent means a fresh start. */
  resumeConversation?: boolean;
  /** Record the names of the worker's missing launch variables this process holds, so a recovery owner with that environment can serve it. */
  callerEnvironment?: true;
  bootstrap?: RecoveryOwnerBootstrap;
}


export interface RecoveryOwnerClient {
  recoverDeadWorker(input: RecoverDeadWorkerOwnerInput): Promise<RecoverDeadWorkerV2Result>;
}

export type RecoveryOwnerDispatch = (input: RecoverDeadWorkerOwnerInput) => Promise<RecoverDeadWorkerV2Result>;

function workspaceHash(cwd: string): string {
  return createHash('sha256').update(cwd).digest('hex');
}

function normalizeRecoveryInstanceId(value: unknown): TeamInstanceId {
  if (!isValidTeamInstanceId(value)) throw new Error('invalid_recovery_instance_id');
  return value.toLowerCase();
}

function recoveryInstanceBinding(input: Pick<RecoverDeadWorkerOwnerInput, 'teamName' | 'cwd' | 'instanceId'>) {
  return createTeamInstanceBinding({
    teamName: input.teamName,
    cwd: input.cwd,
    instanceId: normalizeRecoveryInstanceId(input.instanceId),
  });
}

/** Assert the caller's intended incarnation while the lifecycle lock is held. */
async function assertRecoveryInstanceUnderLock(
  input: Pick<RecoverDeadWorkerOwnerInput, 'teamName' | 'cwd' | 'instanceId'>,
): Promise<void> {
  await assertTeamInstanceUnderLock(recoveryInstanceBinding(input));
}

async function assertRecoveryInstance(
  input: Pick<RecoverDeadWorkerOwnerInput, 'teamName' | 'cwd' | 'instanceId'>,
): Promise<boolean> {
  try {
    const binding = recoveryInstanceBinding(input);
    await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, () =>
      assertRecoveryInstanceUnderLock(input),
    );
    return true;
  } catch {
    return false;
  }
}

function timeoutBudget(timeoutMs: number | undefined, minimum = MIN_RECOVERY_TIMEOUT_MS, maximum = MAX_RECOVERY_TIMEOUT_MS): number {
  if (!Number.isFinite(timeoutMs)) return minimum;
  return Math.max(minimum, Math.min(maximum, Math.floor(timeoutMs!)));
}

function resolveCanonicalReservation(cwd: string, reservation: RecoveryRequestReservation): RecoveryRequestReservation {
  let current = reservation;
  const seen = new Set<string>();
  while (current.alias_of_request_id && !seen.has(current.request_id)) {
    seen.add(current.request_id);
    const parent = readRecoveryRequestReservation(cwd, current.alias_of_request_id);
    if (!parent || parent.operation !== reservation.operation || parent.payload_hash !== reservation.payload_hash
      || parent.workspace_hash !== reservation.workspace_hash || parent.team_name !== reservation.team_name
      || parent.worker_name !== reservation.worker_name
      || parent.instance_id.toLowerCase() !== reservation.instance_id.toLowerCase()
      || parent.recovery_id !== reservation.recovery_id) {
      throw new Error('invalid_persisted_state');
    }
    current = parent;
  }
  if (current.kind !== 'reservation') throw new Error('invalid_persisted_state');
  return current;
}

function findActiveIdenticalReservation(cwd: string, payload: RecoveryRequestPayload): RecoveryRequestReservation | null {
  const targetHash = canonicalRecoveryPayloadHash(payload);
  try {
    for (const name of readdirSync(absPath(cwd, TeamPaths.recoveryRequestsRoot()))) {
      const match = /^(.+)\.pending\.json$/.exec(name);
      if (!match) continue;
      const reservation = readRecoveryRequestReservation(cwd, match[1]);
      if (!reservation || reservation.operation !== payload.operation || reservation.payload_hash !== targetHash
        || reservation.workspace_hash !== payload.workspaceHash || reservation.team_name !== payload.teamName
        || reservation.worker_name !== payload.workerName
        || reservation.instance_id.toLowerCase() !== payload.instanceId.toLowerCase()) continue;
      const canonical = resolveCanonicalReservation(cwd, reservation);
      const outcome = readRecoveryOutcome(cwd, canonical.request_id);
      if (!outcome || outcome.kind === 'phase') return canonical;
    }
  } catch { /* request root has not been created */ }
  return null;
}

export function withRecoveryAdmissionLock<T>(cwd: string, payloadHash: string, fn: () => Promise<T> | T): Promise<T> {
  return withProcessIdentityFileLock(absPath(cwd, TeamPaths.recoveryAdmissionLock(payloadHash)), fn);
}

/** Names only; the values never leave the calling process. Never part of payload_hash. */
export interface RecoveryCallerEnvironment {
  pid: number;
  process_started_at: string;
  names: string[];
}

/** The process that raised a recovery owner. That owner serves the raiser's own intent and does not yield to it. */
export interface RecoveryRaiserIdentity {
  pid: number;
  processStartedAt: string;
}

export interface RecoveryIntentRecord {
  schema_version: 1;
  kind: 'recover-worker';
  request_id: string;
  recovery_id: string;
  team_name: string;
  worker_name: string;
  /** Immutable team incarnation captured at admission. */
  instance_id: string;
  operation: 'recover-worker';
  workspace_hash: string;
  payload_hash: string;
  /** Present only for requests that resume the conversation; never part of payload_hash. */
  resume_conversation?: true;
  /** Present only when the admitting caller asked for its environment and holds a missing name; never part of payload_hash. */
  caller_env?: RecoveryCallerEnvironment;
  created_at: string;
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

async function publishRecoveryOwnerBootstrapCandidate(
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

function hasLiveOrUnknownBootstrapCandidate(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  expectedEpoch: number,
  predecessor: ReturnType<typeof readLatestOwnerEpoch>,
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
      || !isProcessIdentityDead({ pid: value.pid, process_started_at: value.process_started_at })) return true;
  }
  return false;
}

/** Narrow white-box hooks for deterministic crash/retry protocol tests. */

/** Narrow white-box hooks for deterministic crash/retry protocol tests. */
export const recoveryOwnerBootstrapTestHooks = {
  publishCandidate: publishRecoveryOwnerBootstrapCandidate,
  hasLiveOrUnknownCandidate: hasLiveOrUnknownBootstrapCandidate,
  spawn: (implementation?: typeof spawn): typeof spawn => {
    recoveryOwnerSpawn = implementation ?? spawn;
    return recoveryOwnerSpawn;
  },
};

let recoveryOwnerSpawn: typeof spawn = spawn;

function isValidRecoveryCallerEnvironment(value: unknown): value is RecoveryCallerEnvironment {
  const caller = value as Partial<RecoveryCallerEnvironment> | null;
  return typeof caller === 'object' && caller !== null
    && typeof caller.pid === 'number' && Number.isSafeInteger(caller.pid) && caller.pid >= 1
    && isValidProcessStartIdentity(caller.process_started_at)
    && Array.isArray(caller.names) && caller.names.length > 0
    && caller.names.every(name => typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
}

export function parseRecoveryIntent(raw: string): RecoveryIntentRecord {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('invalid_persisted_state');
  }
  const intent = value as Partial<RecoveryIntentRecord> | null;
  if (intent?.schema_version !== 1 || intent.kind !== 'recover-worker'
    || intent.operation !== 'recover-worker' || typeof intent.workspace_hash !== 'string' || !/^[a-f0-9]{64}$/.test(intent.workspace_hash)
    || typeof intent.payload_hash !== 'string' || !/^[a-f0-9]{64}$/.test(intent.payload_hash)
    || typeof intent.request_id !== 'string' || intent.request_id.length === 0
    || typeof intent.recovery_id !== 'string' || intent.recovery_id.length === 0
    || typeof intent.team_name !== 'string' || intent.team_name.length === 0
    || typeof intent.worker_name !== 'string' || intent.worker_name.length === 0
    || !isValidTeamInstanceId(intent.instance_id)
    || (intent.resume_conversation !== undefined && intent.resume_conversation !== true)
    || (intent.caller_env !== undefined && !isValidRecoveryCallerEnvironment(intent.caller_env))
    || intent.payload_hash !== canonicalRecoveryPayloadHash({ operation: intent.operation,
      workspaceHash: intent.workspace_hash, teamName: intent.team_name, workerName: intent.worker_name,
      instanceId: intent.instance_id })
    || typeof intent.created_at !== 'string' || !Number.isFinite(Date.parse(intent.created_at))) {
    throw new Error('invalid_persisted_state');
  }
  return intent as RecoveryIntentRecord;
}

function validateRecoveryIntent(intent: RecoveryIntentRecord, input: RecoverDeadWorkerOwnerInput, recoveryId: string): void {
  const expectedWorkspaceHash = workspaceHash(input.cwd);
  const expectedPayloadHash = canonicalRecoveryPayloadHash({ operation: 'recover-worker', workspaceHash: expectedWorkspaceHash,
    teamName: input.teamName, workerName: input.workerName, instanceId: input.instanceId });
  if (intent.request_id !== input.requestId || intent.recovery_id !== recoveryId || intent.operation !== 'recover-worker'
    || intent.workspace_hash !== expectedWorkspaceHash || intent.payload_hash !== expectedPayloadHash
    || intent.team_name !== input.teamName || intent.worker_name !== input.workerName
    || intent.instance_id.toLowerCase() !== normalizeRecoveryInstanceId(input.instanceId)
    || (intent.resume_conversation === true) !== (input.resumeConversation === true)) {
    throw new Error('invalid_persisted_state');
  }
}

/** Conversation mode of the intent published for a recovery; null while the reservation has no intent yet. */
async function intentResumeMode(cwd: string, teamName: string, recoveryId: string): Promise<boolean | null> {
  try {
    return parseRecoveryIntent(await readFile(absPath(cwd, TeamPaths.recoveryIntent(teamName, recoveryId)), 'utf8'))
      .resume_conversation === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * The identical recovery of a worker that is still in flight, so a caller can join it with its own request ID instead of starting
 * another one. The conversation mode is read from the published intent; a missing intent or a missing field means a fresh start.
 */
export function findPendingRecovery(
  cwd: string,
  teamName: string,
  workerName: string,
  instanceId: string,
): { requestId: string; resumeConversation: boolean } | null {
  const payload: RecoveryRequestPayload = {
    operation: 'recover-worker',
    workspaceHash: workspaceHash(cwd),
    teamName,
    workerName,
    instanceId: normalizeRecoveryInstanceId(instanceId),
  };
  const active = findActiveIdenticalReservation(cwd, payload);
  if (!active) return null;
  let resumeConversation = false;
  try {
    resumeConversation = parseRecoveryIntent(readFileSync(absPath(cwd, TeamPaths.recoveryIntent(teamName, active.recovery_id)), 'utf8'))
      .resume_conversation === true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { requestId: active.request_id, resumeConversation };
}

/**
 * The names of the worker's missing launch variables that this process holds non-empty. Values are read here and never recorded.
 * Nothing is recorded when the caller holds none.
 */
async function callerEnvironmentOf(input: RecoverDeadWorkerOwnerInput): Promise<RecoveryCallerEnvironment | undefined> {
  if (input.callerEnvironment !== true) return undefined;
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) return undefined;
  const current = await readRevisionedTeamConfig(input.teamName, input.cwd).catch(() => null);
  const worker = current?.config.workers?.find(candidate => candidate.name === input.workerName);
  const names = (worker?.launch_env_missing_names ?? []).filter(name => Boolean(process.env[name]));
  return names.length > 0 ? { pid: process.pid, process_started_at: processStartedAt, names } : undefined;
}

/**
 * Publishes the intent by hard link, so an existing intent is never replaced. Callers hold the team lifecycle lock,
 * and a request that finds an intent of another conversation mode fails validation instead of overwriting it.
 */
async function publishIntent(input: RecoverDeadWorkerOwnerInput, recoveryId: string): Promise<void> {
  const path = absPath(input.cwd, TeamPaths.recoveryIntent(input.teamName, recoveryId));
  try {
    validateRecoveryIntent(parseRecoveryIntent(await readFile(path, 'utf8')), input, recoveryId);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const workspaceHashValue = workspaceHash(input.cwd);
  const intentPayload: RecoveryRequestPayload = { operation: 'recover-worker', workspaceHash: workspaceHashValue,
    teamName: input.teamName, workerName: input.workerName, instanceId: normalizeRecoveryInstanceId(input.instanceId) };
  const callerEnvironment = await callerEnvironmentOf(input);
  const intent: RecoveryIntentRecord = { schema_version: 1, kind: 'recover-worker', request_id: input.requestId,
    recovery_id: recoveryId, operation: intentPayload.operation, workspace_hash: intentPayload.workspaceHash,
    payload_hash: canonicalRecoveryPayloadHash(intentPayload), team_name: input.teamName, worker_name: input.workerName,
    instance_id: intentPayload.instanceId,
    ...(input.resumeConversation === true ? { resume_conversation: true as const } : {}),
    ...(callerEnvironment ? { caller_env: callerEnvironment } : {}),
    created_at: new Date().toISOString() };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const candidate = `${path}.candidate.${process.pid}.${randomUUID()}`;
  const candidateHandle = await open(candidate, 'wx', 0o600);
  try {
    await candidateHandle.writeFile(JSON.stringify(intent), 'utf8');
    await candidateHandle.sync();
  } finally {
    await candidateHandle.close();
  }
  try {
    await link(candidate, path);
    validateRecoveryIntent(parseRecoveryIntent(await readFile(path, 'utf8')), input, recoveryId);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    validateRecoveryIntent(parseRecoveryIntent(await readFile(path, 'utf8')), input, recoveryId);
  } finally {
    await unlink(candidate).catch(() => undefined);
  }
}

function timeoutResult(input: RecoverDeadWorkerOwnerInput, recoveryId: string): RecoverDeadWorkerV2Result {
  return { outcome: 'failed', committed: false, error: 'recovery_request_timeout', requestId: input.requestId,
    recoveryId, teamName: input.teamName, workerName: input.workerName, updatedAt: new Date().toISOString(),
    message: 'Timed out waiting for the persistent recovery owner.' };
}

export type TeamRecoveryState = 'v2' | 'team_not_found' | 'runtime_v2_required' | 'invalid_persisted_state';

export async function teamRecoveryState(cwd: string, teamName: string): Promise<TeamRecoveryState> {
  const configPath = absPath(cwd, TeamPaths.config(teamName));
  if (!existsSync(configPath)) return 'team_not_found';
  try {
    const revisioned = await readRevisionedTeamConfig(teamName, cwd);
    if (revisioned) return 'v2';
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    return validateLegacyTeamConfig(config, teamName) ? 'runtime_v2_required' : 'invalid_persisted_state';
  } catch {
    return 'invalid_persisted_state';
  }
}

function terminalResult(
  input: RecoverDeadWorkerOwnerInput,
  recoveryId: string,
  error: 'team_not_found' | 'runtime_v2_required' | 'invalid_persisted_state' | 'runtime_owner_unavailable',
): RecoverDeadWorkerV2Failure {
  const message = error === 'team_not_found'
    ? 'The requested team does not exist.'
    : error === 'runtime_v2_required'
      ? 'Dead-worker recovery requires runtime v2 state.'
      : error === 'invalid_persisted_state'
        ? 'The authoritative team config is unreadable or malformed.'
        : 'The persistent runtime owner identity cannot be verified.';
  return { outcome: 'failed', committed: false, error, requestId: input.requestId, recoveryId,
    teamName: input.teamName, workerName: input.workerName, updatedAt: new Date().toISOString(), message };
}

function persistTerminalResult(input: RecoverDeadWorkerOwnerInput, recoveryId: string, result: RecoverDeadWorkerV2Failure): RecoverDeadWorkerV2Failure {
  writeRecoveryFinal(input.cwd, {
    schema_version: 1, kind: 'final', request_id: input.requestId, recovery_id: recoveryId,
    team_name: input.teamName, worker_name: input.workerName, outcome: 'failed', result,
    error: { code: 'error' in result ? result.error : 'runtime_owner_unavailable', message: result.message, commit_uncertain: false }, continuation: 'none', adoption: 'not_started',
    services: 'terminal_degraded', manifest: 'repair_required', completed_at: result.updatedAt,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  });
  return result;
}

type OwnerAvailability = 'missing' | 'dead' | 'live' | 'unknown';

const OWNER_RAISE_RETRY_INTERVAL_MS = 5_000;
const OWNER_RAISE_RETRY_LIMIT = 3;

function ownerAvailability(cwd: string, teamName: string): OwnerAvailability {
  let owner;
  try { owner = readLatestOwnerEpoch(cwd, teamName); } catch { return 'unknown'; }
  if (!owner) return 'missing';
  if (isProcessIdentityDead(owner)) return 'dead';
  try {
    process.kill(owner.pid, 0);
    return currentProcessStartIdentity(owner.pid) === owner.process_started_at ? 'live' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Epoch that a client may replace: 0 when no owner exists, the latest epoch when it is positively dead, otherwise null. */
function replaceableOwnerEpoch(cwd: string, teamName: string): number | null {
  const availability = ownerAvailability(cwd, teamName);
  if (availability === 'missing') return 0;
  if (availability !== 'dead') return null;
  try { return readLatestOwnerEpoch(cwd, teamName)?.epoch ?? null; } catch { return null; }
}

export function resolveRuntimeCliPath(): string {
  if (process.env.OMC_RUNTIME_CLI_PATH) return process.env.OMC_RUNTIME_CLI_PATH;
  if (typeof __dirname !== 'undefined' && __dirname) {
    return basename(__dirname) === 'bridge'
      ? join(__dirname, 'runtime-cli.cjs')
      : join(__dirname, '../../bridge/runtime-cli.cjs');
  }
  const entry = process.argv[1];
  if (entry && basename(entry) === 'runtime-cli.cjs') return entry;
  throw new Error('runtime_owner_bootstrap_path_unavailable');
}

export function isExpectedRecoveryOwnerSuccessor(
  owner: ReturnType<typeof readLatestOwnerEpoch>,
  expectedEpoch: number,
  childPid: number,
  childProcessStartedAt: string | null,
  fenceOk: boolean,
  expectedNonce?: string,
): boolean {
  return Boolean(owner && childProcessStartedAt && owner.epoch === expectedEpoch && owner.pid === childPid
    && owner.process_started_at === childProcessStartedAt && (!expectedNonce || owner.nonce === expectedNonce) && fenceOk);
}

async function bootstrapPersistentOwner(input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null): Promise<boolean> {
  type BootstrapSetup = {
    reservation: RecoveryRequestReservation;
    expectedEpoch: number;
    bootstrapNonce: string;
    child: ChildProcess;
    childPid: number;
    childProcessStartedAt: string;
  };
  let childFailed = false;
  const onChildFailure = () => { childFailed = true; };
  let setup: BootstrapSetup | null = null;
  try {
    // Hold the lifecycle lock only through identity validation, child spawn,
    // and immutable candidate publication.  The child must acquire the same
    // lock during prepareRecoveryOwnerBootstrap, so waiting under this lock
    // would deadlock the election handshake.
    setup = await withTeamInstanceLifecycleLock(input.cwd, input.teamName, async () => {
      let predecessor;
      try { predecessor = readLatestOwnerEpoch(input.cwd, input.teamName); } catch { return null; }
      const reservation = readRecoveryRequestReservation(input.cwd, input.requestId);
      if (priorEpoch !== (predecessor?.epoch ?? null)
        || (predecessor && !isProcessIdentityDead(predecessor))
        || !reservation || reservation.kind !== 'reservation' || reservation.recovery_id.length === 0
        || reservation.team_name !== input.teamName || reservation.worker_name !== input.workerName
        || reservation.instance_id.toLowerCase() !== normalizeRecoveryInstanceId(input.instanceId)) return null;
      try {
        await assertRecoveryInstanceUnderLock(input);
      } catch {
        return null;
      }
      const predecessorEpoch = predecessor?.epoch ?? 0;
      const expectedEpoch = predecessorEpoch + 1;
      if (hasLiveOrUnknownBootstrapCandidate(input, reservation.recovery_id, expectedEpoch, predecessor)) return null;
      const bootstrapNonce = randomUUID();
      // The successor learns who raised it, so it serves that caller's intent instead of yielding to it.
      const raiserStartedAt = currentProcessStartIdentity();
      if (!raiserStartedAt) return null;
      let child: ChildProcess;
      try {
        child = recoveryOwnerSpawn(process.execPath, [resolveRuntimeCliPath()], {
          cwd: input.cwd,
          detached: true,
          stdio: 'ignore',
          env: {
            ...process.env,
            OMC_RECOVERY_OWNER_INPUT: JSON.stringify(input),
            OMC_RECOVERY_OWNER_EXPECTED_EPOCH: String(expectedEpoch),
            OMC_RECOVERY_OWNER_PREDECESSOR_EPOCH: String(predecessorEpoch),
            OMC_RECOVERY_OWNER_PREDECESSOR_NONCE: predecessor?.nonce ?? '',
            OMC_RECOVERY_OWNER_NONCE: bootstrapNonce,
            OMC_RECOVERY_OWNER_PREDECESSOR_PID: String(predecessor?.pid ?? 0),
            OMC_RECOVERY_OWNER_PREDECESSOR_STARTED_AT: predecessor?.process_started_at ?? '',
            OMC_RECOVERY_OWNER_RECOVERY_ID: reservation.recovery_id,
            OMC_RECOVERY_OWNER_RAISER_PID: String(process.pid),
            OMC_RECOVERY_OWNER_RAISER_STARTED_AT: raiserStartedAt,
          },
        });
      } catch {
        return null;
      }
      child.once('error', onChildFailure);
      child.once('exit', onChildFailure);
      child.unref();
      const childPid = child.pid;
      if (typeof childPid !== 'number' || !Number.isSafeInteger(childPid) || childPid < 1) return null;
      const childProcessStartedAt = currentProcessStartIdentity(childPid);
      if (childFailed) return null;
      // No candidate names the child yet, so it cannot own the epoch. Stop it instead of leaving an untracked process running.
      if (!childProcessStartedAt) {
        child.kill('SIGKILL');
        return null;
      }
      try {
        await publishRecoveryOwnerBootstrapCandidate(input, reservation.recovery_id, expectedEpoch, bootstrapNonce,
          childPid, childProcessStartedAt, predecessor);
      } catch {
        child.kill('SIGKILL');
        return null;
      }
      return { reservation, expectedEpoch, bootstrapNonce, child, childPid, childProcessStartedAt };
    });
  } catch {
    return false;
  }
  if (!setup) return false;
  const {
    reservation,
    expectedEpoch,
    bootstrapNonce,
    child,
    childPid,
    childProcessStartedAt,
  } = setup;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (childFailed) return false;
    let owner;
    try { owner = readLatestOwnerEpoch(input.cwd, input.teamName); } catch { return false; }
    const config = await readRevisionedTeamConfig(input.teamName, input.cwd).catch(() => null);
    const configBound = config?.config.runtime_owner_epoch;
    const active = config?.config.active_recovery;
    const fenceOk = owner ? checkOwnerFence(input.cwd, input.teamName, { epoch: owner.epoch, nonce: owner.nonce }).ok : false;
    if (isExpectedRecoveryOwnerSuccessor(owner, expectedEpoch, childPid, childProcessStartedAt, fenceOk, bootstrapNonce)
      && config?.config.instance_id?.toLowerCase() === normalizeRecoveryInstanceId(input.instanceId)
      && configBound?.epoch === expectedEpoch && configBound.nonce === bootstrapNonce
      && configBound.pid === childPid && configBound.process_started_at === childProcessStartedAt
      && active?.request_id === input.requestId && active?.recovery_id === reservation.recovery_id
      && active?.worker_name === input.workerName && active?.owner_epoch === expectedEpoch && active?.owner_nonce === bootstrapNonce) {
      if (childFailed || child.exitCode !== null || child.signalCode !== null) return false;
      child.removeListener('error', onChildFailure);
      child.removeListener('exit', onChildFailure);
      return true;
    }
    if (owner && (owner.epoch > expectedEpoch || (owner.epoch === expectedEpoch && owner.pid !== childPid))) return false;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

/** Durable admission/replay client. The injected owner alone performs recovery effects. */
export function createRecoveryOwnerClient(
  dispatch: RecoveryOwnerDispatch,
  timing: { minTimeoutMs?: number; maxTimeoutMs?: number; pollIntervalMs?: number; persistentOwnerBootstrap?: boolean;
    ownerRaiseRetryIntervalMs?: number;
    bootstrapOwner?: (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => Promise<boolean> } = {},
): RecoveryOwnerClient {
  /**
   * Bootstraps a missing or dead owner of this team for that intent's own request; a live or unknown owner is left alone.
   * Returns the epoch this call published, or null when no owner was raised.
   */
  const raiseOwner = async (ownerInput: RecoverDeadWorkerOwnerInput): Promise<number | null> => {
    if (await teamRecoveryState(ownerInput.cwd, ownerInput.teamName) !== 'v2') return null;
    const availability = ownerAvailability(ownerInput.cwd, ownerInput.teamName);
    if (availability === 'unknown' || availability === 'live') return null;
    let priorEpoch: number | null = null;
    try { priorEpoch = readLatestOwnerEpoch(ownerInput.cwd, ownerInput.teamName)?.epoch ?? null; } catch { priorEpoch = null; }
    const expectedEpoch = (priorEpoch ?? 0) + 1;
    const bootstrapOwner = timing.bootstrapOwner ?? bootstrapPersistentOwner;
    // Custom test/integration hooks do not perform the child election
    // handshake; still preflight their intended instance before any
    // callback effect.  The real bootstrap acquires the lifecycle lock
    // only for setup, then waits outside it.
    if (bootstrapOwner !== bootstrapPersistentOwner) {
      try {
        const binding = recoveryInstanceBinding(ownerInput);
        return await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
          await assertRecoveryInstanceUnderLock(ownerInput);
          return await bootstrapOwner(ownerInput, priorEpoch) ? expectedEpoch : null;
        });
      } catch {
        // The request stays pending; no owner was raised for it.
        return null;
      }
    }
    return await bootstrapOwner(ownerInput, priorEpoch) ? expectedEpoch : null;
  };
  return {
    async recoverDeadWorker(input: RecoverDeadWorkerOwnerInput): Promise<RecoverDeadWorkerV2Result> {
      const requestId = input.requestId || randomUUID();
      // An unreadable config keeps the local window; the existing checks below report its state.
      const remote = await readRevisionedTeamConfig(input.teamName, input.cwd)
        .then((team) => team?.config.workers.some((worker) => worker.name === input.workerName && worker.remote !== undefined) ?? false)
        .catch(() => false);
      const normalized = { ...input, requestId, instanceId: normalizeRecoveryInstanceId(input.instanceId),
        timeoutMs: timeoutBudget(input.timeoutMs,
        timing.minTimeoutMs ?? (remote ? REMOTE_RECOVERY_TIMEOUT_MS : MIN_RECOVERY_TIMEOUT_MS),
        timing.maxTimeoutMs ?? (remote ? REMOTE_RECOVERY_TIMEOUT_MS : MAX_RECOVERY_TIMEOUT_MS)) };
      const payload: RecoveryRequestPayload = { operation: 'recover-worker', workspaceHash: workspaceHash(normalized.cwd),
        teamName: normalized.teamName, workerName: normalized.workerName, instanceId: normalized.instanceId };
      const admitted = await withTeamInstanceLifecycleLock(
        normalized.cwd, normalized.teamName,
        async () => {
          const existing = readRecoveryRequestReservation(normalized.cwd, requestId);
          const existingMatchesPayload = Boolean(existing
            && existing.operation === payload.operation
            && existing.payload_hash === canonicalRecoveryPayloadHash(payload)
            && existing.workspace_hash === payload.workspaceHash
            && existing.team_name === payload.teamName
            && existing.worker_name === payload.workerName
            && existing.instance_id.toLowerCase() === payload.instanceId);
          // A valid immutable final is replayable through its reservation even
          // after the named state has been disposed or replaced.  Do not
          // attempt to assert that old instance against a successor.
          if (existingMatchesPayload) {
            const existingCanonical = resolveCanonicalReservation(normalized.cwd, existing!);
            const existingFinalState = readRecoveryFinalState(normalized.cwd, existingCanonical.request_id);
            if (existingFinalState.kind === 'invalid') throw new Error('invalid_persisted_state');
            const existingOutcome = readRecoveryOutcome(normalized.cwd, existingCanonical.request_id);
            if (isMatchingRecoveryFinal(existingOutcome, {
              requestId: existingCanonical.request_id,
              recoveryId: existingCanonical.recovery_id,
              teamName: normalized.teamName,
              workerName: normalized.workerName,
            })) {
              return { kind: 'final' as const, result: existingOutcome.result };
            }
          }
          // A fresh by-name request may only create a reservation after the
          // current named state has been classified.  Missing, legacy, and
          // malformed state are read-only diagnostics: return the typed
          // failure without manufacturing an unowned reservation, intent, or
          // terminal final. Existing request IDs intentionally bypass this
          // check so an old incarnation can replay its durable final or remain
          // pending without being rebound to a replacement.
          if (!existing) {
            const state = await teamRecoveryState(normalized.cwd, normalized.teamName);
            if (state !== 'v2') {
              return {
                kind: 'terminal' as const,
                result: terminalResult(normalized, '', state),
              };
            }
          }
          const active = findActiveIdenticalReservation(normalized.cwd, payload);
          // An identical request in flight is joined only when it asks for the same conversation mode. A reservation
          // without a published intent has no mode yet, so the joiner publishes its own intent below.
          const activeMode = active ? await intentResumeMode(normalized.cwd, normalized.teamName, active.recovery_id) : null;
          if (active && activeMode !== null && activeMode !== (normalized.resumeConversation === true)) {
            return { kind: 'busy' as const, recoveryId: active.recovery_id,
              ownerInput: { ...normalized, requestId: active.request_id, resumeConversation: activeMode } };
          }
          // Any reservation/intent publication must first prove that the
          // caller's intended instance still owns the canonical name.  A
          // stale request from instance A therefore remains pending when B
          // occupies the name, instead of being rebound to B.
          if (!existing || existingMatchesPayload || active) {
            try {
              await assertRecoveryInstanceUnderLock(normalized);
            } catch {
              return { kind: 'blocked' as const, recoveryId: existing?.recovery_id ?? '' };
            }
          }
          const admission = await withRecoveryAdmissionLock(normalized.cwd, canonicalRecoveryPayloadHash(payload), () => {
            return active
              ? aliasActiveRecoveryRequest(normalized.cwd, requestId, payload, active)
              : reserveRecoveryRequest(normalized.cwd, requestId, payload);
          });
          if (admission.kind === 'conflict') return { kind: 'conflict' as const, admission };
          const canonical = resolveCanonicalReservation(normalized.cwd, admission.reservation);
          if (canonical.instance_id.toLowerCase() !== normalized.instanceId) {
            throw new Error('invalid_persisted_state');
          }
          const prior = readRecoveryOutcome(normalized.cwd, canonical.request_id);
          const priorFinalState = readRecoveryFinalState(normalized.cwd, canonical.request_id);
          if (priorFinalState.kind === 'invalid') throw new Error('invalid_persisted_state');
          if (isMatchingRecoveryFinal(prior, { requestId: canonical.request_id, recoveryId: canonical.recovery_id,
            teamName: normalized.teamName, workerName: normalized.workerName })) {
            return { kind: 'final' as const, result: prior.result };
          }
          const canonicalInput = { ...normalized, requestId: canonical.request_id };
          if (timing.persistentOwnerBootstrap) {
            const state = await teamRecoveryState(normalized.cwd, normalized.teamName);
            if (state !== 'v2') {
              const result = terminalResult(canonicalInput, canonical.recovery_id, state);
              return { kind: 'final' as const, result: persistTerminalResult(canonicalInput, canonical.recovery_id, result) };
            }
          }
          await publishIntent(canonicalInput, canonical.recovery_id);
          return { kind: 'pending' as const, admission, canonical, canonicalInput };
        },
      );
      if (admitted.kind === 'blocked') {
        return timeoutResult(normalized, admitted.recoveryId);
      }
      if (admitted.kind === 'busy') {
        // The intent in flight keeps its mode; its missing or dead owner is raised before the conflict is reported.
        if (timing.persistentOwnerBootstrap) await raiseOwner(admitted.ownerInput);
        return { outcome: 'failed', committed: false, error: 'team_mutation_busy', requestId,
          recoveryId: admitted.recoveryId, teamName: normalized.teamName, workerName: normalized.workerName,
          updatedAt: new Date().toISOString(),
          message: 'An identical recovery request with a different conversation mode is already in progress.' };
      }
      if (admitted.kind === 'terminal') return admitted.result;
      if (admitted.kind === 'conflict') {
        return { outcome: 'failed', committed: false, error: 'recovery_attempt_conflict', requestId,
          recoveryId: admitted.admission.reservation.recovery_id, teamName: normalized.teamName, workerName: normalized.workerName,
          updatedAt: new Date().toISOString(), message: 'Request ID is already reserved for a different recovery payload.' };
      }
      if (admitted.kind === 'final') return admitted.result;
      const { admission, canonical, canonicalInput } = admitted;
      const outcomeRequestId = canonical.request_id;
      // Bootstrap publication/rebind is intentionally transient. A child may have
      // published the immutable successor epoch but lost its config CAS; the same
      // canonical request must remain replayable rather than being terminalized.
      // raisedEpoch is the owner this client raised; once it is dead this client never raises again for it.
      let raisedEpoch: number | null = null;
      let lastRaiseAt = Date.now();
      let retryEpoch: number | null = null;
      let retries = 0;
      if (timing.persistentOwnerBootstrap) {
        raisedEpoch = await raiseOwner(canonicalInput);
        lastRaiseAt = Date.now();
      } else if (admission.kind === 'created') {
        void (async () => {
          if (!await assertRecoveryInstance(canonicalInput)) return;
          await dispatch(canonicalInput);
        })().catch(() => {
          // The durable intent remains pending for the persistent owner to retry.
        });
      }
      const deadline = Date.now() + normalized.timeoutMs;
      while (Date.now() < deadline) {
        const outcome = readRecoveryOutcome(normalized.cwd, outcomeRequestId);
        const finalState = readRecoveryFinalState(normalized.cwd, outcomeRequestId);
        if (finalState.kind === 'invalid') throw new Error('invalid_persisted_state');
        if (isMatchingRecoveryFinal(outcome, { requestId: outcomeRequestId, recoveryId: canonical.recovery_id,
          teamName: normalized.teamName, workerName: normalized.workerName })) return outcome.result;
        // A missing or dead owner is raised again at a fixed interval, at most OWNER_RAISE_RETRY_LIMIT times per epoch;
        // an owner this client raised itself is never replaced once it is dead.
        if (timing.persistentOwnerBootstrap
          && Date.now() - lastRaiseAt >= (timing.ownerRaiseRetryIntervalMs ?? OWNER_RAISE_RETRY_INTERVAL_MS)) {
          lastRaiseAt = Date.now();
          const epoch = replaceableOwnerEpoch(normalized.cwd, normalized.teamName);
          if (epoch !== null && epoch !== raisedEpoch) {
            if (epoch !== retryEpoch) {
              retryEpoch = epoch;
              retries = 0;
            }
            if (retries < OWNER_RAISE_RETRY_LIMIT) {
              retries += 1;
              raisedEpoch = await raiseOwner(canonicalInput) ?? raisedEpoch;
            }
          }
        }
        await new Promise(resolve => setTimeout(resolve, timing.pollIntervalMs ?? 250));
      }
      return timeoutResult(normalized, canonical.recovery_id);
    },
  };
}

let installedRecoveryOwnerDispatch: RecoveryOwnerDispatch | undefined;

/** Install the long-lived owner dispatcher without coupling the public client to runtime-cli startup. */
export function setRuntimeOwnerDispatch(dispatch: RecoveryOwnerDispatch | undefined): void {
  installedRecoveryOwnerDispatch = dispatch;
}

/**
 * Stable named client used by runtime-v2. Admission is durable and dispatch is
 * non-recursive: the runtime owner invokes the private executor, never the
 * public recoverDeadWorkerV2 facade.
 */
export async function requestRuntimeOwnerRecovery(input: RecoverDeadWorkerOwnerInput): Promise<RecoverDeadWorkerV2Result> {
  const dispatch = installedRecoveryOwnerDispatch ?? (async (ownerInput: RecoverDeadWorkerOwnerInput) => {
    const reservation = readRecoveryRequestReservation(ownerInput.cwd, ownerInput.requestId);
    return timeoutResult(ownerInput, reservation?.recovery_id ?? '');
  });
  return createRecoveryOwnerClient(dispatch, { persistentOwnerBootstrap: !installedRecoveryOwnerDispatch }).recoverDeadWorker(input);
}
