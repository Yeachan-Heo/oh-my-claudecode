import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { link, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { captureOwnedProcessGroup, terminateOwnedProcessGroup } from '../platform/process-utils.js';
import { readWindowsProcessTableSync } from '../platform/windows-process-table.js';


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
import { atomicWriteJson } from './fs-utils.js';
import type { TeamSessionMode } from './tmux-session.js';
import type { ShutdownOptionsV2, ShutdownTeamV2Result } from './runtime-v2.js';
import { absPath, assertTeamStatePathSafeSync, canonicalTeamStatePath, TeamPaths } from './state-paths.js';
import { assertTeamInstanceUnderLock, createTeamInstanceBinding, withTeamInstanceLifecycleLock } from './team-instance.js';
import {
  checkOwnerFence,
  publishOwnerEpoch,
  requireOwnerProcessIdentity,
  currentProcessStartIdentity,
  currentStrictProcessStartIdentity,
  observeProcessIdentity,
  isProcessIdentityDead,
  isValidProcessStartIdentity,
  isValidStrictProcessStartIdentity,
  readLatestOwnerEpoch,
} from './team-owner-epoch.js';
import { isValidTeamInstanceId, type RecoverDeadWorkerV2Failure, type RecoverDeadWorkerV2Result, type TeamInstanceId } from './types.js';
import { withProcessIdentityFileLock } from './process-identity-lock.js';
import type { TeamConfig, TeamInstanceBinding, TeamRuntimeOwnerEpoch } from './types.js';
import { saveTeamConfig, readRevisionedTeamConfig, validateLegacyTeamConfig } from './monitor.js';

const MIN_RECOVERY_TIMEOUT_MS = 180_000;
const MAX_RECOVERY_TIMEOUT_MS = 300_000;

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
      || inspectServiceOwnerGroup(value.pid, value.process_started_at, undefined, ownerTeamTreePaths(input.cwd, { name: input.teamName })).status !== 'stopped') return true;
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
    || intent.instance_id.toLowerCase() !== normalizeRecoveryInstanceId(input.instanceId)) {
    throw new Error('invalid_persisted_state');
  }
}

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
  const intent: RecoveryIntentRecord = { schema_version: 1, kind: 'recover-worker', request_id: input.requestId,
    recovery_id: recoveryId, operation: intentPayload.operation, workspace_hash: intentPayload.workspaceHash,
    payload_hash: canonicalRecoveryPayloadHash(intentPayload), team_name: input.teamName, worker_name: input.workerName,
    instance_id: intentPayload.instanceId,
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

function ownerAvailability(cwd: string, teamName: string): OwnerAvailability {
  let owner;
  try { owner = readLatestOwnerEpoch(cwd, teamName); } catch { return 'unknown'; }
  if (!owner) return 'missing';
  const group = inspectServiceOwnerGroup(owner.pid, owner.process_started_at, owner.service_owner_started_at, ownerTeamTreePaths(cwd, { name: teamName }));
  if (group.status === 'stopped') return 'dead';
  if (group.status === 'ours-running') return group.leaderAlive ? 'live' : 'unknown';
  if (isProcessIdentityDead(owner)) return 'unknown';
  try {
    process.kill(owner.pid, 0);
    return currentProcessStartIdentity(owner.pid) === owner.process_started_at ? 'live' : 'unknown';
  } catch {
    return 'unknown';
  }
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

export interface StartupOwnerInput {
  sessionMode: TeamSessionMode;
  teamName: string;
  cwd: string;
  instanceId: string;
  generation: number;
  attemptId: string;
  bases: Record<string, string>;
}

export interface StartServiceOwnerOptions {
  startupTimeoutMs?: number;
}

/** The launcher holds the instance lock until the child acknowledges registration. */
export async function startServiceOwner(
  config: TeamConfig, cwd: string, bases: Record<string, string>, sessionMode: TeamSessionMode = 'detached-session',
  options: StartServiceOwnerOptions = {},
): Promise<void> {
  const service = config.service_descriptor!;
  const input: StartupOwnerInput = {
    teamName: config.name, cwd, instanceId: config.instance_id!,
    generation: service.service_generation, attemptId: service.service_attempt_id, bases, sessionMode,
  };
  const logPath = join(absPath(cwd, TeamPaths.root(config.name)), 'service-owner.log');
  assertTeamStatePathSafeSync(cwd, logPath);
  const log = openSync(logPath, 'ax', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [resolveRuntimeCliPath(), '--service-owner', input.instanceId], {
      cwd, detached: true, stdio: ['ignore', 'ignore', log, 'ipc'],
    });
  } finally {
    closeSync(log);
  }
  const ready = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('service_owner_exited')));
    child.once('message', message => {
      if (message === input.attemptId) resolve();
      else reject(new Error('service_owner_registration_failed'));
    });
  });
  // An early exit can race the config write.
  void ready.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  let publishedOwner: ReturnType<typeof publishOwnerEpoch> | undefined;
  let childProcessStartedAt: string | undefined;
  let childStrictStartedAt: string | undefined;
  try {
    if (!child.pid) throw new Error('service_owner_spawn_failed');
    childProcessStartedAt = currentProcessStartIdentity(child.pid) ?? undefined;
    childStrictStartedAt = currentStrictProcessStartIdentity(child.pid) ?? undefined;
    publishedOwner = publishOwnerEpoch(cwd, config.name, 1, {
      pid: child.pid, processStartedAt: childProcessStartedAt,
      serviceOwnerStartedAt: childStrictStartedAt,
    });
    requireOwnerProcessIdentity(publishedOwner, child.pid);
    config.runtime_owner_epoch = publishedOwner;
    await saveTeamConfig(config, cwd, config.state_revision);
    child.send(input);
    await Promise.race([ready, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('service_owner_timeout')), options.startupTimeoutMs ?? 15_000);
    })]);
    for (let retry = 0; ; retry += 1) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('service_owner_fence_lost');
      const fence = checkOwnerFence(cwd, config.name, publishedOwner);
      if (fence.ok) break;
      // A malformed epoch read is inconclusive; retry briefly before killing the registered owner.
      if (fence.reason !== 'malformed' || retry >= 20) throw new Error('service_owner_fence_lost');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  } catch (error) {
    const pid = child.pid;
    if (pid) {
      const startedAt = publishedOwner?.process_started_at ?? childProcessStartedAt;
      const strictStartedAt = publishedOwner?.service_owner_started_at ?? childStrictStartedAt;
      let termination: ServiceOwnerGroupTermination | 'identity-unavailable' = 'unknown';
      try {
        termination = startedAt
          ? await terminateServiceOwnerProcessGroup(pid, startedAt, strictStartedAt, undefined, ownerTeamTreePaths(cwd, config))
          : 'identity-unavailable';
      } catch {
        termination = 'unknown';
      }
      if (termination !== 'terminated' && termination !== 'already-dead') {
        const failure = new Error(
          `service_owner_process_group_alive: owner process group ${pid} was not confirmed gone (${termination}): ${error instanceof Error ? error.message : String(error)}`,
        ) as Error & { code?: string; cause?: unknown };
        failure.code = 'service_owner_process_group_alive';
        failure.cause = error;
        throw failure;
      }
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (child.connected) child.disconnect();
    child.unref();
  }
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
        || (predecessor && inspectServiceOwnerGroup(predecessor.pid, predecessor.process_started_at, predecessor.service_owner_started_at, ownerTeamTreePaths(input.cwd, { name: input.teamName })).status !== 'stopped')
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
      if (!childProcessStartedAt || childFailed) return null;
      try {
        await publishRecoveryOwnerBootstrapCandidate(input, reservation.recovery_id, expectedEpoch, bootstrapNonce,
          childPid, childProcessStartedAt, predecessor);
      } catch {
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
    bootstrapOwner?: (input: RecoverDeadWorkerOwnerInput, priorEpoch: number | null) => Promise<boolean> } = {},
): RecoveryOwnerClient {
  return {
    async recoverDeadWorker(input: RecoverDeadWorkerOwnerInput): Promise<RecoverDeadWorkerV2Result> {
      const requestId = input.requestId || randomUUID();
      const normalized = { ...input, requestId, instanceId: normalizeRecoveryInstanceId(input.instanceId),
        timeoutMs: timeoutBudget(input.timeoutMs,
        timing.minTimeoutMs ?? MIN_RECOVERY_TIMEOUT_MS, timing.maxTimeoutMs ?? MAX_RECOVERY_TIMEOUT_MS) };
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
      if (admitted.kind === 'terminal') return admitted.result;
      if (admitted.kind === 'conflict') {
        return { outcome: 'failed', committed: false, error: 'recovery_attempt_conflict', requestId,
          recoveryId: admitted.admission.reservation.recovery_id, teamName: normalized.teamName, workerName: normalized.workerName,
          updatedAt: new Date().toISOString(), message: 'Request ID is already reserved for a different recovery payload.' };
      }
      if (admitted.kind === 'final') return admitted.result;
      const { admission, canonical, canonicalInput } = admitted;
      const outcomeRequestId = canonical.request_id;
      if (timing.persistentOwnerBootstrap) {
        const state = await teamRecoveryState(normalized.cwd, normalized.teamName);
        let ownerReady: boolean | null = false;
        if (state === 'v2') {
          const availability = ownerAvailability(normalized.cwd, normalized.teamName);
          if (availability === 'unknown') ownerReady = null;
          else if (availability === 'live') ownerReady = true;
          else {
            let priorEpoch: number | null = null;
            try { priorEpoch = readLatestOwnerEpoch(normalized.cwd, normalized.teamName)?.epoch ?? null; } catch { priorEpoch = null; }
            const bootstrapOwner = timing.bootstrapOwner ?? bootstrapPersistentOwner;
            // Custom test/integration hooks do not perform the child election
            // handshake; still preflight their intended instance before any
            // callback effect.  The real bootstrap acquires the lifecycle lock
            // only for setup, then waits outside it.
            if (bootstrapOwner !== bootstrapPersistentOwner) {
              try {
                const binding = recoveryInstanceBinding(canonicalInput);
                ownerReady = await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
                  await assertRecoveryInstanceUnderLock(canonicalInput);
                  return bootstrapOwner(canonicalInput, priorEpoch);
                });
              } catch {
                ownerReady = false;
              }
            } else {
              ownerReady = await bootstrapOwner(canonicalInput, priorEpoch);
            }
          }
        }
        // Bootstrap publication/rebind is intentionally transient. A child may have
        // published the immutable successor epoch but lost its config CAS; the same
        // canonical request must remain replayable rather than being terminalized.
        if (ownerReady === null || ownerReady === false) {
          // Leave the intent/reservation intact and wait for a subsequent owner or retry.
        }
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

// The reply must survive disposal of the team's state directory. Keep one
// mailbox per instance and owner, alongside the external reservation.
function shutdownMailbox(binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch): string {
  const root = TeamPaths.teamInstanceAuthorityRoot(binding.workspace_hash, binding.team_name);
  const key = createHash('sha256').update(JSON.stringify([binding.instance_id, owner.epoch, owner.nonce])).digest('hex');
  return canonicalTeamStatePath(binding.cwd, join(root, `shutdown-${key}.json`));
}

interface ShutdownMessage {
  id: string;
  deadline: number;
  options?: ShutdownOptionsV2;
  result?: ShutdownTeamV2Result;
  error?: string;
}

function readShutdownMessage(cwd: string, path: string): ShutdownMessage | null {
  if (!existsSync(path)) return null;
  assertTeamStatePathSafeSync(cwd, path);
  return JSON.parse(readFileSync(path, 'utf8')) as ShutdownMessage;
}

interface OwnerGroupMember {
  pid: number;
  session: number;
  startTicks: number;
}

type OwnerGroupInspection =
  | { status: 'stopped' }
  | { status: 'alive'; members: OwnerGroupMember[] }
  | { status: 'unknown' };

/**
 * The detached owner has a single source of truth for whether its process group is gone,
 * still ours and running, or cannot be proven either way. `stopped` authorizes continuing
 * cleanup without sending a signal; `ours-running` authorizes stopping our own group;
 * `unknown` must fail closed (and names any processes that remain unproven).
 */
export type ServiceOwnerGroupState =
  | { status: 'stopped' }
  | { status: 'ours-running'; pids: number[]; leaderAlive: boolean }
  | { status: 'unknown'; pids?: number[] };

function readLinuxProcStat(pid: number): { state: string; pgid: number; session: number; startTicks: number } | null {
  const stat = (() => {
    try {
      return readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return null;
      throw error;
    }
  })();
  if (stat === null) return null;
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new Error('invalid_linux_proc_stat');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const state = fields[0] ?? '';
  const pgid = Number(fields[2]);
  const session = Number(fields[3]);
  const startTicks = Number(fields[19]);
  if (!state || !Number.isInteger(pgid) || !Number.isInteger(session) || !Number.isFinite(startTicks)) {
    throw new Error('invalid_linux_proc_stat');
  }
  return { state, pgid, session, startTicks };
}

function isProcessGroupConfirmedEmpty(groupId: number): boolean {
  try {
    process.kill(-groupId, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function readLinuxBootId(): string | null {
  try {
    const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(bootId) ? bootId : null;
  } catch {
    return null;
  }
}

function uniquePids(pids: number[]): number[] {
  return Array.from(new Set(pids)).sort((a, b) => a - b);
}

const execFileAsync = promisify(execFile);

interface WindowsOwnerTreeMember {
  pid: number;
  startTicks: string;
  depth: number;
}

type WindowsOwnerTree =
  | { status: 'stopped' }
  | { status: 'unknown'; pids?: number[] }
  | { status: 'ours-running'; leaderAlive: boolean; members: WindowsOwnerTreeMember[] };

/** Paths that identify a team's repository and worktrees in Windows process command lines. */
export function ownerTeamTreePaths(
  cwd: string,
  config?: {
    name?: string;
    team_state_root?: string;
    workers?: ReadonlyArray<{
      working_dir?: string;
      worktree_path?: string;
      worktree_repo_root?: string;
    }>;
  },
): string[] {
  const paths = new Set<string>();
  const add = (value: string | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed) paths.add(trimmed);
  };
  add(cwd);
  add(config?.team_state_root);
  if (config?.name) {
    add(join(cwd, '.omc', 'team', config.name));
    add(join(cwd, '.omc', 'team', config.name, 'worktrees'));
  }
  for (const worker of config?.workers ?? []) {
    add(worker.working_dir);
    add(worker.worktree_path);
    add(worker.worktree_repo_root);
  }
  return [...paths];
}

function normalizeWindowsCommandLinePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function windowsCommandLineNamesTeam(commandLine: string, teamPaths: readonly string[]): boolean {
  if (!commandLine || teamPaths.length === 0) return false;
  const normalizedCommandLine = commandLine.replace(/\\/g, '/').toLowerCase();
  for (const teamPath of teamPaths) {
    const normalizedPath = normalizeWindowsCommandLinePath(teamPath);
    if (!normalizedPath) continue;
    let index = normalizedCommandLine.indexOf(normalizedPath);
    while (index !== -1) {
      const before = index > 0 ? normalizedCommandLine[index - 1] : undefined;
      const after = normalizedCommandLine[index + normalizedPath.length];
      const beforeOk = before === undefined
        || (!/[a-z0-9._-]/.test(before) && !(normalizedPath.startsWith('/') && before === '/'));
      const afterOk = after === undefined || !/[a-z0-9._-]/.test(after);
      if (beforeOk && afterOk) return true;
      index = normalizedCommandLine.indexOf(normalizedPath, index + 1);
    }
  }
  return false;
}

function windowsParentLinkIsBroken(table: Map<number, { ppid: number; startTicks: string | null }>, entry: { pid: number; ppid: number; startTicks: string | null }): boolean {
  if (entry.ppid <= 1 || entry.ppid === entry.pid) return false;
  const parent = table.get(entry.ppid);
  if (!parent) return true;
  if (parent.startTicks === null || entry.startTicks === null) return false;
  try {
    return BigInt(parent.startTicks) > BigInt(entry.startTicks);
  } catch {
    return false;
  }
}

function windowsOwnerStartTicks(
  serviceOwnerStartedAt: string | undefined,
  processStartedAt: string,
): string | null {
  const strict = isValidStrictProcessStartIdentity(serviceOwnerStartedAt, 'win32')
    ? serviceOwnerStartedAt
    : isValidStrictProcessStartIdentity(processStartedAt, 'win32')
      ? processStartedAt
      : undefined;
  if (!strict) return null;
  const match = /^win32:([1-9]\d*)$/.exec(strict);
  return match ? match[1] : null;
}

/**
 * Windows has no POSIX process group. Bind the owner's Git/hook descendants to
 * its creation time through trusted Win32_Process parent links: a child must
 * have started no earlier than its parent, and a reused owner PID excludes
 * children created by the new incarnation. An unreadable child under an owned
 * process makes the tree unknown so cleanup fails closed.
 *
 * A hook grandchild can outlive its direct parent, breaking the parent chain.
 * Once the owner is dead, we also inspect the same table for processes started
 * at or after the owner whose parent is missing or was replaced by a newer
 * process, and that can be tied to this team by a command line naming the
 * repository or a worktree. Those processes make the tree unknown and are
 * named in the refusal, but are never terminated on that evidence alone. This
 * tie is best-effort: a hook whose command line does not name the repository or
 * one of its worktrees cannot be distinguished from an unrelated orphan from
 * the available data and is therefore not refused. Unrelated orphans that do
 * not name the team remain ignored so an ordinary Windows shutdown still works.
 */
function readWindowsOwnerTree(
  pid: number,
  rootStartTicks: string,
  teamPaths: readonly string[] = [],
): WindowsOwnerTree {
  if (!Number.isInteger(pid) || pid <= 1 || !/^[1-9]\d*$/.test(rootStartTicks)) return { status: 'unknown' };
  const table = readWindowsProcessTableSync();
  if (!table) return { status: 'unknown' };
  const rootRow = table.get(pid);
  if (rootRow && rootRow.startTicks === null) return { status: 'unknown', pids: [pid] };
  const rootTicks = BigInt(rootStartTicks);
  let rootAlive = false;
  let excludeChildAtOrAfter: bigint | undefined;
  if (rootRow && rootRow.startTicks !== null) {
    const rowTicks = BigInt(rootRow.startTicks);
    if (rowTicks === rootTicks) rootAlive = true;
    else excludeChildAtOrAfter = rowTicks;
  } else {
    try {
      process.kill(pid, 0);
      return { status: 'unknown', pids: [pid] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return { status: 'unknown', pids: [pid] };
    }
  }
  const byParent = new Map<number, Array<{ pid: number; startTicks: string | null }>>();
  for (const [childPid, entry] of table) {
    if (entry.ppid === childPid) continue;
    const list = byParent.get(entry.ppid);
    const row = { pid: childPid, startTicks: entry.startTicks };
    if (list) list.push(row);
    else byParent.set(entry.ppid, [row]);
  }
  const seen = new Set<number>([pid]);
  const members: WindowsOwnerTreeMember[] = [];
  const queue: Array<{ pid: number; startTicks: bigint; depth: number }> = [];
  let ambiguous = false;
  const ambiguousPids = new Set<number>();
  for (const child of byParent.get(pid) ?? []) {
    if (child.pid === pid) continue;
    if (child.startTicks === null || !/^[1-9]\d*$/.test(child.startTicks)) {
      ambiguous = true;
      ambiguousPids.add(child.pid);
      continue;
    }
    const ticks = BigInt(child.startTicks);
    if (ticks < rootTicks) continue;
    if (excludeChildAtOrAfter !== undefined && ticks >= excludeChildAtOrAfter) continue;
    if (seen.has(child.pid)) continue;
    seen.add(child.pid);
    members.push({ pid: child.pid, startTicks: child.startTicks, depth: 0 });
    queue.push({ pid: child.pid, startTicks: ticks, depth: 0 });
  }
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const child of byParent.get(parent.pid) ?? []) {
      if (child.pid === parent.pid) continue;
      if (child.startTicks === null || !/^[1-9]\d*$/.test(child.startTicks)) {
        ambiguous = true;
        ambiguousPids.add(child.pid);
        continue;
      }
      const ticks = BigInt(child.startTicks);
      if (ticks < parent.startTicks) continue;
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      members.push({ pid: child.pid, startTicks: child.startTicks, depth: parent.depth + 1 });
      queue.push({ pid: child.pid, startTicks: ticks, depth: parent.depth + 1 });
    }
  }
  const orphanPids = new Set<number>();
  if (!rootAlive && teamPaths.length > 0) {
    for (const [candidatePid, entry] of table) {
      if (candidatePid <= 1 || candidatePid === pid || seen.has(candidatePid)) continue;
      if (entry.startTicks === null || !/^[1-9]\d*$/.test(entry.startTicks)) continue;
      let ticks: bigint;
      try {
        ticks = BigInt(entry.startTicks);
      } catch {
        continue;
      }
      if (ticks < rootTicks) continue;
      if (excludeChildAtOrAfter !== undefined && ticks >= excludeChildAtOrAfter) continue;
      if (!windowsParentLinkIsBroken(table, { pid: candidatePid, ppid: entry.ppid, startTicks: entry.startTicks })) continue;
      if (!windowsCommandLineNamesTeam(entry.commandLine, teamPaths)) continue;
      orphanPids.add(candidatePid);
    }
  }
  if (ambiguous || orphanPids.size > 0) {
    const pids = uniquePids([
      ...(rootAlive ? [pid] : []),
      ...members.map(member => member.pid),
      ...ambiguousPids,
      ...orphanPids,
    ]);
    return pids.length > 0 ? { status: 'unknown', pids } : { status: 'unknown' };
  }
  if (rootAlive) return { status: 'ours-running', leaderAlive: true, members };
  if (members.length > 0) return { status: 'ours-running', leaderAlive: false, members };
  return { status: 'stopped' };
}

function windowsOwnerTreeTerminationScript(
  targets: Array<{ pid: number; startTicks: string }>,
  waitMs: number,
): string {
  const targetLines = targets
    .map(target => `  [pscustomobject]@{ Id = ${target.pid}; Ticks = '${target.startTicks}' }`)
    .join('\n');
  return [
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class OmcNative {',
    '  [DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr handle);',
    '  [DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr handle);',
    '}',
    '"@',
    '$targets = @(',
    targetLines,
    ')',
    '$owned = @{}',
    'foreach ($t in $targets) {',
    '  $procId = [int]$t.Id; $expected = [string]$t.Ticks',
    '  try {',
    '    $p = [System.Diagnostics.Process]::GetProcessById($procId)',
    '    if ($p.HasExited) { continue }',
    '    $actual = [string]$p.StartTime.ToUniversalTime().Ticks',
    '    if ($actual -ne $expected) { continue }',
    '    if (-not $owned.ContainsKey($procId)) {',
    '      [void][OmcNative]::NtSuspendProcess($p.Handle)',
    '      $owned[$procId] = @{ Process = $p; Depth = 0; Suspended = $true; StartTicks = $actual }',
    '    }',
    '  } catch {}',
    '}',
    'for ($pass = 0; $pass -lt 64; $pass++) {',
    '  $added = $false',
    '  foreach ($row in Get-CimInstance Win32_Process) {',
    '    $parent = [int]$row.ParentProcessId; $id = [int]$row.ProcessId',
    '    if ($owned.ContainsKey($id) -or -not $owned.ContainsKey($parent)) { continue }',
    '    try {',
    '      $p = [System.Diagnostics.Process]::GetProcessById($id)',
    '      if ($p.HasExited) { continue }',
    '      $start = [string]$p.StartTime.ToUniversalTime().Ticks',
    '      if (-not $start -or ([bigint]$start -lt [bigint]$owned[$parent].StartTicks)) { continue }',
    '      [void][OmcNative]::NtSuspendProcess($p.Handle)',
    '      $owned[$id] = @{ Process = $p; Depth = ([int]$owned[$parent].Depth + 1); Suspended = $true; StartTicks = $start }',
    '      $added = $true',
    '    } catch {}',
    '  }',
    '  if (-not $added) { break }',
    '}',
    'if ($owned.Count -eq 0) { exit 2 }',
    'try {',
    '  $ordered = $owned.Values | Sort-Object -Property Depth -Descending',
    '  foreach ($entry in $ordered) {',
    '    try {',
    '      if (-not $entry.Process.HasExited) { $entry.Process.Kill() }',
    '      $entry.Suspended = $false',
    '    } catch {',
    '      foreach ($e in $owned.Values) { try { if ($e.Suspended -and -not $e.Process.HasExited) { [void][OmcNative]::NtResumeProcess($e.Process.Handle) } } catch {} }',
    '      exit 4',
    '    }',
    '  }',
    `  $deadline = [DateTime]::UtcNow.AddMilliseconds(${waitMs})`,
    '  foreach ($entry in $ordered) {',
    '    $remaining = [int][Math]::Max(1, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)',
    '    if (-not $entry.Process.HasExited -and -not $entry.Process.WaitForExit($remaining)) { exit 5 }',
    '  }',
    '  exit 0',
    '} catch {',
    '  foreach ($e in $owned.Values) { try { if ($e.Suspended -and -not $e.Process.HasExited) { [void][OmcNative]::NtResumeProcess($e.Process.Handle) } } catch {} }',
    '  exit 6',
    '} finally {',
    '  foreach ($e in $owned.Values) { try { if ($e.Suspended -and -not $e.Process.HasExited) { [void][OmcNative]::NtResumeProcess($e.Process.Handle) } } catch {} }',
    '}',
  ].join('\n');
}

async function runWindowsOwnerTreeTermination(
  targets: Array<{ pid: number; startTicks: string }>,
  timeoutMs: number,
): Promise<'terminated' | 'already-dead' | 'unknown' | 'deadline-exceeded'> {
  if (targets.length === 0) return 'already-dead';
  for (const target of targets) {
    if (!Number.isSafeInteger(target.pid) || target.pid <= 1 || target.pid === process.pid
      || !/^[1-9]\d*$/.test(target.startTicks)) return 'unknown';
  }
  const waitMs = Math.max(1, Math.floor(timeoutMs));
  const deadline = Date.now() + timeoutMs;
  try {
    await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      windowsOwnerTreeTerminationScript(targets, waitMs)], {
      encoding: 'utf8', timeout: Math.max(1, waitMs), windowsHide: true, maxBuffer: 1024 * 1024,
    });
    return 'terminated';
  } catch (error: unknown) {
    const status = (error as { status?: number; code?: number }).status ?? (error as { code?: number }).code;
    if (status === 2) return 'already-dead';
    if (status === 5) return 'deadline-exceeded';
    if (Date.now() >= deadline) return 'deadline-exceeded';
    return 'unknown';
  }
}

function inspectOwnerGroup(groupId: number): OwnerGroupInspection {
  if (!Number.isInteger(groupId) || groupId <= 1) return { status: 'unknown' };
  if (process.platform === 'linux') {
    let entries: string[];
    try {
      entries = readdirSync('/proc');
    } catch {
      return { status: 'unknown' };
    }
    const members: OwnerGroupMember[] = [];
    let skippedUnreadable = false;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      let stat: ReturnType<typeof readLinuxProcStat>;
      try {
        stat = readLinuxProcStat(Number(entry));
      } catch {
        // The entry may be a live member of our group (EACCES/EIO/malformed).
        // Only ENOENT/ESRCH below proves the process exited, so an incomplete
        // scan may not call the group stopped without an empty-group probe.
        skippedUnreadable = true;
        continue;
      }
      if (!stat || stat.pgid !== groupId) continue;
      // An unreaped zombie keeps the group visible even after all work has stopped.
      if (stat.state === 'Z' || stat.state === 'X') continue;
      members.push({ pid: Number(entry), session: stat.session, startTicks: stat.startTicks });
    }
    if (members.length > 0) return { status: 'alive', members };
    // Unrelated hidepid entries must not block cleanup when the group itself is empty.
    if (skippedUnreadable && !isProcessGroupConfirmedEmpty(groupId)) return { status: 'unknown' };
    return { status: 'stopped' };
  }
  if (process.platform === 'darwin') {
    try {
      // macOS `ps` reports its session column as a kernel session pointer (or 0), not a session id.
      // Group membership comes from pgid. XNU forkproc() refuses a PID while it is still
      // in pghash or the session table, so a live process at a reused PID cannot hide
      // an older group that shares the id.
      const listing = execFileSync('ps', ['-ax', '-o', 'pid=,pgid=,stat='], {
        encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
      });
      const members: OwnerGroupMember[] = [];
      for (const line of listing.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (fields.length < 3) continue;
        const pid = Number(fields[0]);
        const pgid = Number(fields[1]);
        const state = fields[2] ?? '';
        if (!Number.isInteger(pid) || pid <= 0 || pgid !== groupId) continue;
        if (state.startsWith('Z') || state.startsWith('X')) continue;
        members.push({ pid, session: groupId, startTicks: 0 });
      }
      return members.length > 0 ? { status: 'alive', members } : { status: 'stopped' };
    } catch {
      return { status: 'unknown' };
    }
  }
  return { status: 'unknown' };
}

/** Inspect the detached owner and its process group as one stopped / ours-running / unknown answer. */
export function inspectServiceOwnerGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  teamPaths: readonly string[] = [],
): ServiceOwnerGroupState {
  if (!Number.isInteger(pid) || pid <= 1) return { status: 'unknown' };

  // Windows has no POSIX process group: the creation-bound owner tree is
  // verified through Win32_Process parent links and start times.
  if (process.platform === 'win32') {
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (pid === process.pid) {
      if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
      const current = currentProcessStartIdentity(pid);
      if (!current) return { status: 'unknown', pids: [pid] };
      const recorded = `win32:${rootStartTicks}`;
      return current === processStartedAt || current === recorded
        ? { status: 'ours-running', pids: [pid], leaderAlive: true }
        : { status: 'stopped' };
    }
    if (!rootStartTicks) return { status: 'unknown', pids: [pid] };
    const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (tree.status === 'unknown') return tree.pids && tree.pids.length > 0
      ? { status: 'unknown', pids: tree.pids }
      : { status: 'unknown' };
    if (tree.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids([
      ...(tree.leaderAlive ? [pid] : []),
      ...tree.members.map(member => member.pid),
    ]);
    return { status: 'ours-running', pids, leaderAlive: tree.leaderAlive };
  }

  if (pid === process.pid) {
    // A PID reused by this process cannot still reference the old owner's live process group.
    return isProcessIdentityDead({ pid, process_started_at: processStartedAt })
      ? { status: 'stopped' }
      : (() => {
          const current = currentProcessStartIdentity(pid);
          if (!current) return { status: 'unknown' } as const;
          return current === processStartedAt
            ? { status: 'ours-running', pids: [pid], leaderAlive: true } as const
            : { status: 'unknown' } as const;
        })();
  }
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined || ownGroup === pid) return { status: 'unknown' };

  if (process.platform === 'linux') {
    const match = serviceOwnerStartedAt ? /^linux:([^:]+):([1-9]\d*)$/.exec(serviceOwnerStartedAt) : null;
    const strictTicks = match ? Number(match[2]) : NaN;
    const strict = match && isValidStrictProcessStartIdentity(serviceOwnerStartedAt) && Number.isSafeInteger(strictTicks)
      ? { bootId: match[1], ticks: strictTicks }
      : undefined;
    const bootId = readLinuxBootId();
    // A different boot cannot contain the recorded owner or its group, even if this
    // boot's PID table now happens to use the same pid/start-tick pair.
    if (strict && bootId && strict.bootId !== bootId) return { status: 'stopped' };

    let leaderStat: ReturnType<typeof readLinuxProcStat>;
    try {
      leaderStat = readLinuxProcStat(pid);
    } catch {
      return { status: 'unknown' };
    }
    if (leaderStat) {
      const terminal = leaderStat.state === 'Z' || leaderStat.state === 'X';
      if (strict) {
        if (!bootId) return { status: 'unknown' };
        const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
        // Unknown or unreadable identity must fail closed; a different incarnation
        // at this PID proves the old group is gone and must not be signalled.
        if (observed === 'unknown') return { status: 'unknown' };
        if (observed === 'dead') return { status: 'stopped' };
        if (!terminal) {
          if (leaderStat.pgid !== pid) return { status: 'unknown', pids: [pid] };
          return { status: 'ours-running', pids: [pid], leaderAlive: true };
        }
      } else {
        if (!isValidProcessStartIdentity(processStartedAt, 'linux')) {
          return { status: 'unknown', pids: terminal ? undefined : [pid] };
        }
        if (`linux:${leaderStat.startTicks}` !== processStartedAt) return { status: 'stopped' };
        if (!terminal) return { status: 'unknown', pids: [pid] };
      }
    }

    const group = inspectOwnerGroup(pid);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const memberPids = uniquePids(group.members.map(member => member.pid));
    const pids = leaderStat && leaderStat.state !== 'Z' && leaderStat.state !== 'X'
      ? uniquePids([pid, ...memberPids])
      : memberPids;
    if (!strict || !bootId) return { status: 'unknown', pids };
    if (!group.members.every(member => member.session === pid && member.startTicks >= strict.ticks)) {
      return { status: 'unknown', pids };
    }
    return { status: 'ours-running', pids, leaderAlive: false };
  }

  if (process.platform === 'darwin') {
    const strictValid = isValidStrictProcessStartIdentity(serviceOwnerStartedAt);
    let alive: 'alive' | 'gone' | 'unknown';
    try {
      process.kill(pid, 0);
      alive = 'alive';
    } catch (error) {
      alive = (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'unknown';
    }
    if (alive === 'unknown') return { status: 'unknown' };
    if (alive === 'alive') {
      if (!strictValid) return { status: 'unknown', pids: [pid] };
      const observed = observeProcessIdentity({ pid, process_started_at: serviceOwnerStartedAt! });
      if (observed === 'unknown') return { status: 'unknown' };
      // XNU forkproc() refuses a PID while it is still in pghash or the session
      // table, so a different incarnation at this PID proves the old group is gone.
      if (observed === 'dead') return { status: 'stopped' };
      const leader = inspectDarwinLeader(pid);
      if (leader.status === 'unknown') return { status: 'unknown', pids: [pid] };
      if (leader.status === 'gone') {
        alive = 'gone';
      } else if (leader.status === 'live') {
        if (leader.pgid !== pid) return { status: 'unknown', pids: [pid] };
        return { status: 'ours-running', pids: [pid], leaderAlive: true };
      }
    }
    const group = inspectOwnerGroup(pid);
    if (group.status === 'unknown') return { status: 'unknown' };
    if (group.status === 'stopped') return { status: 'stopped' };
    const pids = uniquePids(group.members.map(member => member.pid));
    if (!strictValid) return { status: 'unknown', pids };
    return { status: 'ours-running', pids, leaderAlive: false };
  }

  return { status: 'unknown' };
}

function inspectDarwinLeader(
  pid: number,
): { status: 'live' | 'zombie'; pgid: number } | { status: 'gone' } | { status: 'unknown' } {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'pgid=,stat='], {
      encoding: 'utf8', stdio: 'pipe', timeout: 2_000, windowsHide: true,
    }).trim();
    const fields = out.split(/\s+/);
    const pgid = Number(fields[0]);
    const state = fields[1] ?? '';
    if (!Number.isInteger(pgid) || pgid <= 0 || !state) return { status: 'unknown' };
    return { status: state.startsWith('Z') || state.startsWith('X') ? 'zombie' : 'live', pgid };
  } catch {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return { status: 'gone' };
    }
    return { status: 'unknown' };
  }
}

type ServiceOwnerGroupTermination = 'terminated' | 'already-dead' | 'identity-mismatch' | 'unknown' | 'deadline-exceeded';

/** Signal the detached owner's process group (Git and hooks inherit it) and wait until it is gone. */
async function terminateServiceOwnerProcessGroup(
  pid: number,
  processStartedAt: string,
  serviceOwnerStartedAt?: string,
  deadlineMs = 2_000,
  teamPaths: readonly string[] = [],
): Promise<ServiceOwnerGroupTermination> {
  if (process.platform === 'win32') {
    if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
    const rootStartTicks = windowsOwnerStartTicks(serviceOwnerStartedAt, processStartedAt);
    if (!rootStartTicks) return 'unknown';
    const initial = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
    if (initial.status === 'stopped') return 'already-dead';
    if (initial.status === 'unknown') return 'unknown';
    const deadline = Date.now() + deadlineMs;
    let result: ServiceOwnerGroupTermination = 'already-dead';
    while (true) {
      const tree = readWindowsOwnerTree(pid, rootStartTicks, teamPaths);
      if (tree.status === 'unknown') return 'unknown';
      if (tree.status === 'stopped') return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return 'deadline-exceeded';
      const targets = (tree.leaderAlive
        ? [{ pid, startTicks: rootStartTicks }, ...tree.members]
        : tree.members)
        .filter(target => target.pid > 1 && target.pid !== process.pid)
        .map(target => ({ pid: target.pid, startTicks: target.startTicks }));
      if (targets.length === 0) return 'unknown';
      const termination = await runWindowsOwnerTreeTermination(targets, remaining);
      if (termination === 'unknown') return 'unknown';
      if (termination === 'deadline-exceeded') return 'deadline-exceeded';
      if (termination === 'terminated') result = 'terminated';
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  if (pid <= 1 || pid === process.pid) return 'identity-mismatch';
  const ownGroup = captureOwnedProcessGroup(process.pid)?.processGroupId;
  if (ownGroup === undefined) return 'unknown';
  if (ownGroup === pid) return 'identity-mismatch';
  const initial = inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths);
  if (initial.status === 'stopped') return 'already-dead';
  if (initial.status === 'unknown') return 'unknown';
  const deadline = Date.now() + deadlineMs;
  let result: ServiceOwnerGroupTermination = 'already-dead';
  if (initial.leaderAlive && process.platform === 'linux') {
    if (!processStartedAt.startsWith('linux:')) return 'identity-mismatch';
    const terminated = await terminateOwnedProcessGroup({
      pid, processGroupId: pid, expectedStartIdentity: processStartedAt.slice('linux:'.length),
      deadlineAt: new Date(deadline).toISOString(), force: true,
    });
    if (terminated === 'identity-mismatch' || terminated === 'unknown' || terminated === 'deadline-exceeded') return terminated;
    if (terminated === 'terminated') result = 'terminated';
  } else {
    // The leader is gone, a zombie, or a live Darwin session leader; the group was
    // already proven ours by inspectServiceOwnerGroup.
    try {
      process.kill(-pid, 'SIGKILL');
      result = 'terminated';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return 'unknown';
    }
  }
  while (true) {
    const current = inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths);
    if (current.status === 'stopped') return result;
    if (current.status === 'unknown') return 'unknown';
    if (Date.now() >= deadline) return 'deadline-exceeded';
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** True only when the detached owner is gone and no work remains in its process group. */
export function isServiceOwnerGroupConfirmedStopped(
  pid: number, processStartedAt: string, serviceOwnerStartedAt?: string, teamPaths: readonly string[] = [],
): boolean {
  return inspectServiceOwnerGroup(pid, processStartedAt, serviceOwnerStartedAt, teamPaths).status === 'stopped';
}

export interface DeadOwnerActiveFenceDecisions {
  /** Fences the dead owner or its finished helper processes still name; safe to clear. */
  release: { active_recovery: boolean; active_scale_down: boolean; active_scale_up: boolean };
  /** Fences still owned by live work that must keep blocking shutdown. */
  block: { active_recovery: boolean; active_scale_down: boolean; active_scale_up: boolean };
}

/**
 * Decide which active fences survive a confirmed-dead owner. A scale record is
 * releasable only when the process it names is confirmed gone (or is the dead
 * owner itself); a recovery record only when it belongs to the dead owner's
 * epoch and nonce. Anything else keeps blocking shutdown.
 */
export function decideDeadOwnerActiveFences(
  config: Pick<TeamConfig, 'active_recovery' | 'active_scale_down' | 'active_scale_up'>,
  deadOwner: Pick<TeamRuntimeOwnerEpoch, 'epoch' | 'nonce' | 'pid' | 'process_started_at'>,
): DeadOwnerActiveFenceDecisions {
  const release = { active_recovery: false, active_scale_down: false, active_scale_up: false };
  const block = { active_recovery: false, active_scale_down: false, active_scale_up: false };
  const recovery = config.active_recovery;
  if (recovery) {
    if (recovery.owner_epoch === deadOwner.epoch && recovery.owner_nonce === deadOwner.nonce) {
      release.active_recovery = true;
    } else {
      block.active_recovery = true;
    }
  }
  const processGone = (record: { pid: number; process_started_at: string }): boolean =>
    (record.pid === deadOwner.pid && record.process_started_at === deadOwner.process_started_at)
    || isProcessIdentityDead(record);
  if (config.active_scale_down) {
    if (processGone(config.active_scale_down)) release.active_scale_down = true;
    else block.active_scale_down = true;
  }
  const scaleUp = config.active_scale_up;
  if (scaleUp) {
    if (processGone(scaleUp)) release.active_scale_up = true;
    else if (scaleUp.phase !== 'committed') block.active_scale_up = true;
  }
  return { release, block };
}

/**
 * A detached owner is launched either as the initial service owner (mode in
 * argv) or as a recovery successor (only the runtime path in argv, mode in
 * OMC_RECOVERY_OWNER_INPUT). Bind either launch form to this instance.
 */
function ownedServiceOwnerLaunchMatches(pid: number, instanceId: string): boolean {
  let argv: string[];
  try {
    argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
  } catch {
    return false;
  }
  if (argv[argv.length - 1] === '') argv.pop();
  if (argv.length === 4 && argv[2] === '--service-owner' && argv[3] === instanceId) return true;
  if (argv.length !== 2) return false;
  let environ: string;
  try {
    environ = readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    return false;
  }
  for (const entry of environ.split('\0')) {
    if (!entry.startsWith('OMC_RECOVERY_OWNER_INPUT=')) continue;
    try {
      const input = JSON.parse(entry.slice('OMC_RECOVERY_OWNER_INPUT='.length)) as { instanceId?: unknown };
      return typeof input.instanceId === 'string'
        && normalizeRecoveryInstanceId(input.instanceId) === instanceId;
    } catch {
      return false;
    }
  }
  return false;
}

/** Caller must hold the team instance lifecycle lock. */
export async function retireServiceOwnerGroupUnderLock(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, allowDrain: boolean,
): Promise<boolean | 'recovering'> {
  const { cwd, team_name: teamName } = binding;
  await assertTeamInstanceUnderLock(binding);
  const config = (await readRevisionedTeamConfig(teamName, cwd))?.config;
  const teamPaths = ownerTeamTreePaths(cwd, config);
  const current = config?.runtime_owner_epoch;
  const fence = checkOwnerFence(cwd, teamName, owner);
  if (!config?.service_descriptor?.auto_merge_enabled || config.instance_id !== binding.instance_id
    || !current || current.epoch !== owner.epoch || current.nonce !== owner.nonce
    || current.pid !== owner.pid || current.process_started_at !== owner.process_started_at
    || !fence.ok
    || owner.pid <= 1 || owner.pid === process.pid
    || config.lifecycle_state === 'stopped') {
    throw new Error('shutdown_request_timeout');
  }
  const group = inspectServiceOwnerGroup(
    owner.pid, owner.process_started_at, fence.record.service_owner_started_at, teamPaths,
  );
  if (group.status === 'unknown') {
    if (group.pids && group.pids.length > 0) {
      throw new Error(`runtime_owner_group_unverified:pids=${group.pids.join(',')}`);
    }
    throw new Error('runtime_owner_fence_lost');
  }
  // The owner and its group are confirmed gone (or its PID now names another
  // boot/process): stale crash fences do not block cleanup, and no signal is sent.
  if (group.status === 'stopped') return true;
  if (group.leaderAlive) {
    if (config.active_recovery) return 'recovering';
    if (config.active_scale_down
      || (config.active_scale_up && config.active_scale_up.phase !== 'committed')) {
      throw new Error('shutdown_request_timeout');
    }
  } else {
    // A dead leader cannot finish its recovery or scale operation; only live
    // separate processes and foreign recovery attempts still block the group.
    const fences = decideDeadOwnerActiveFences(config, owner);
    if (fences.block.active_recovery) return 'recovering';
    if (fences.block.active_scale_down || fences.block.active_scale_up) {
      throw new Error('shutdown_request_timeout');
    }
  }
  if (allowDrain && config.lifecycle_state === 'shutting_down') return false;
  if (group.leaderAlive) {
    requireOwnerProcessIdentity(fence.record, owner.pid, owner.process_started_at);
    if (process.platform === 'linux' && !ownedServiceOwnerLaunchMatches(owner.pid, binding.instance_id)) {
      throw new Error('runtime_owner_fence_lost');
    }
  }
  const result = await terminateServiceOwnerProcessGroup(
    owner.pid, owner.process_started_at, fence.record.service_owner_started_at, undefined, teamPaths,
  );
  if (result !== 'terminated' && result !== 'already-dead') {
    throw new Error(result === 'deadline-exceeded' ? 'runtime_owner_unavailable' : 'runtime_owner_fence_lost');
  }
  return true;
}

async function retireStalledServiceOwner(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, path: string, id: string, allowDrain: boolean,
): Promise<boolean | 'recovering'> {
  const { cwd, team_name: teamName } = binding;
  return withTeamInstanceLifecycleLock(cwd, teamName, async () => {
    const message = readShutdownMessage(cwd, path);
    if (message?.id !== id || !message.options) return false;
    return retireServiceOwnerGroupUnderLock(binding, owner, allowDrain);
  });
}

/** Publish under the lifecycle lock, then wait only after releasing it. */
export function requestOwnerShutdown(
  binding: TeamInstanceBinding, owner: TeamRuntimeOwnerEpoch, options: ShutdownOptionsV2,
  retryLocally?: () => Promise<ShutdownTeamV2Result>,
) {
  const path = shutdownMailbox(binding, owner);
  assertTeamStatePathSafeSync(binding.cwd, path);
  const prior = readShutdownMessage(binding.cwd, path);
  if (prior?.options && prior.deadline > Date.now()) throw new Error('shutdown_in_progress');
  const deadline = Date.now() + timeoutBudget(options.timeoutMs);
  const id = randomUUID();
  atomicWriteJson(path, { id, deadline, options });
  return async (): Promise<ShutdownTeamV2Result> => {
    let forceAt = Date.now() + 5_000;
    let allowDrain = true;
    try {
      while (Date.now() < deadline) {
        // Read after the liveness probe: a clean owner exits immediately after publishing.
        const dead = isProcessIdentityDead(owner);
        const reply = readShutdownMessage(binding.cwd, path);
        if (reply?.id !== id) throw new Error('shutdown_request_lost');
        if (!reply.options) {
          if (reply.result) return reply.result;
          throw new Error(reply.error ?? 'shutdown_request_failed');
        }
        if (options.force && retryLocally) {
          if (dead || Date.now() >= forceAt) {
            // A dead owner still has its detached process group: Git and hooks inherit it.
            const retired = await retireStalledServiceOwner(binding, owner, path, id, dead ? false : allowDrain);
            if (retired === true) return await retryLocally();
            if (retired === 'recovering') {
              // Keep the request alive without consuming the owner's drain allowance.
              forceAt = Date.now() + 5_000;
            } else if (!dead) {
              allowDrain = false;
              forceAt = Date.now() + 30_000 + Math.max(0, options.timeoutMs ?? 15_000);
            }
          }
        } else if (dead) throw new Error('runtime_owner_unavailable');
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('shutdown_request_timeout');
    } finally {
      await withTeamInstanceLifecycleLock(binding.cwd, binding.team_name, async () => {
        if (readShutdownMessage(binding.cwd, path)?.id === id) await unlink(path);
      }).catch(error => process.stderr.write(`[runtime-owner] shutdown mailbox cleanup failed: ${error}\n`));
    }
  };
}

/** Called by the fenced owner loop. Only completed disposal ends the loop. */
export async function processOwnerShutdown(
  teamName: string, cwd: string, instanceId: string,
  shutdown: (team: string, cwd: string, options: ShutdownOptionsV2) => Promise<ShutdownTeamV2Result>,
  owner: TeamRuntimeOwnerEpoch,
): Promise<boolean> {
  const path = shutdownMailbox(createTeamInstanceBinding({ teamName, cwd, instanceId }), owner);
  let request: ShutdownMessage | null;
  try { request = readShutdownMessage(cwd, path); } catch (error) {
    process.stderr.write(`[runtime-owner] shutdown request unreadable: ${error}\n`);
    return false;
  }
  if (!request?.options || !Number.isFinite(request.deadline) || request.deadline <= Date.now()) return false;
  if (owner.pid !== process.pid || owner.process_started_at !== currentProcessStartIdentity()
    || !checkOwnerFence(cwd, teamName, owner).ok) return false;
  const { id, deadline, options } = request;
  let reply: ShutdownMessage;
  try {
    const result = await shutdown(teamName, cwd, {
      instanceId, force: options.force === true, ralph: options.ralph === true,
      timeoutMs: Number.isFinite(options.timeoutMs) ? options.timeoutMs : undefined,
    });
    reply = { id, deadline, result };
  } catch (error) {
    reply = { id, deadline, error: error instanceof Error ? error.message : String(error) };
  }
  let replyPublished = false;
  for (;;) {
    try {
      if (readShutdownMessage(cwd, path)?.id === id) atomicWriteJson(path, reply);
      replyPublished = true;
      break;
    } catch (error) {
      process.stderr.write(`[runtime-owner] shutdown reply failed: ${error}\n`);
      if (Date.now() >= deadline) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  if (!replyPublished) {
    process.stderr.write('[runtime-owner] shutdown reply could not be persisted before deadline\n');
    return false;
  }
  return reply.result?.outcome === 'cleaned';
}
