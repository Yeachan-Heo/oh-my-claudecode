/**
 * The state of the remote workers on this host that the remote worker modules share: the directory of a worker, its branch and
 * ref, the state root of its team, its stored spec, its delivered files and contact time, the permission ceiling, the lock that
 * serialises the operations on one worker, and the staging area for bytes that move. Every operation reaches this state through
 * these functions. Layout: remote-workers/<worker_id>/ holds the worker; remote-workers/<worker_id>.start.lock sits beside it.
 */
import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { RemoteError, readCeiling, remoteRoot } from '../../scripts/lib/remote-runs.mjs';
import { acquireFileLock, releaseFileLock } from '../lib/file-lock.js';
import { OmcPaths } from '../lib/worktree-paths.js';
import { readJsonObjectOrNull, writeJsonAtomic } from './remote-files.js';
import { REMOTE_WORKER_ID_PATTERN, type DeliveredEntry, type RemoteWorkerSpec } from './remote-protocol.js';
import { validateTeamName } from './team-name.js';

const DIR_MODE = 0o700;
/** How long withWorkerLock waits for another operation on the same worker before it reports worker_conflict. */
const LOCK_TIMEOUT_MS = 30_000;
/** Staged bytes older than this were left by an operation that did not finish, and are removed. */
const STAGING_MAX_AGE_MS = 3_600_000;

/** The spec of a worker as spec.json holds it: the spec the host prepared, with the grant it belongs to and the digest of the spec. */
export type StoredWorkerSpec = RemoteWorkerSpec & { digest: string };

const WORKTREE_READY_MARKER = 'worktree.ready';

function remoteWorkersDir(): string {
  return join(remoteRoot(), 'remote-workers');
}

function checkedWorkerId(workerId: string): string {
  if (!REMOTE_WORKER_ID_PATTERN.test(workerId)) throw new RemoteError('bad_request', 'worker_id is not a remote worker id');
  return workerId;
}

function checkedTeam(team: string): string {
  try {
    return validateTeamName(team);
  } catch (error) {
    throw new RemoteError('bad_request', error instanceof Error ? error.message : 'team is not a team name');
  }
}

/** The directory of a worker. An id that is not a remote worker id is refused before any path is built from it. */
export function remoteWorkerDir(workerId: string): string {
  return join(remoteWorkersDir(), checkedWorkerId(workerId));
}

/** The git branch of a worker's worktree. */
export function workerBranch(workerId: string): string {
  return `omc-remote/${checkedWorkerId(workerId)}`;
}

/** The git ref that keeps a worker's commits while its worktree is gone. */
export function workerRef(workerId: string): string {
  return `refs/omc/remote/${checkedWorkerId(workerId)}`;
}

/** The team state root of a worker: where the agent keeps its team files. */
export function workerStateRoot(workerId: string, team: string): string {
  return join(remoteWorkerDir(workerId), OmcPaths.STATE, 'team', checkedTeam(team));
}

function isStoredSpec(value: Record<string, unknown>): value is Record<string, unknown> & StoredWorkerSpec {
  return typeof value.grant === 'string'
    && typeof value.team === 'string'
    && typeof value.worker === 'string'
    && typeof value.digest === 'string';
}

/**
 * The stored spec of a worker, or null when there is none or it belongs to another grant. A worker of another grant looks the same
 * as no worker at all.
 */
export function readGrantSpec(workerId: string, grant: string): StoredWorkerSpec | null {
  const stored = readJsonObjectOrNull(join(remoteWorkerDir(workerId), 'spec.json'), 'worker_state_invalid');
  if (stored === null || stored.grant !== grant) return null;
  if (!isStoredSpec(stored)) throw new RemoteError('worker_state_invalid', 'spec.json does not hold a worker spec');
  return stored;
}

/** The stored spec of a worker of this grant. Fails with worker_not_found when there is none. */
export function requireGrantSpec(workerId: string, grant: string): StoredWorkerSpec {
  const spec = readGrantSpec(workerId, grant);
  if (spec === null) throw new RemoteError('worker_not_found', 'no worker of this grant has that id');
  return spec;
}

function isDeliveredEntry(value: unknown): value is DeliveredEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<Record<keyof DeliveredEntry, unknown>>;
  return (typeof entry.sha256 === 'string' || entry.sha256 === null)
    && (entry.rejected === undefined || typeof entry.rejected === 'string')
    && (entry.host_refused === undefined || entry.host_refused === true);
}

/**
 * The entries of delivered.json, keyed by the path relative to the team state root, for example `workers/<worker>/files/out/a.pdf`,
 * or none when nothing was delivered yet.
 */
export function readDelivered(workerId: string): Record<string, DeliveredEntry> {
  const stored = readJsonObjectOrNull(join(remoteWorkerDir(workerId), 'delivered.json'), 'delivered_invalid');
  if (stored === null) return {};
  for (const entry of Object.values(stored)) {
    if (!isDeliveredEntry(entry)) throw new RemoteError('delivered_invalid', 'delivered.json has an entry that is not a file version');
  }
  return stored as Record<string, DeliveredEntry>;
}

/** Adds entries to delivered.json, replacing the entries with the same key. The caller holds the worker lock. */
export function recordDelivered(workerId: string, entries: Record<string, DeliveredEntry>): void {
  if (Object.keys(entries).length === 0) return;
  writeJsonAtomic(join(remoteWorkerDir(workerId), 'delivered.json'), { ...readDelivered(workerId), ...entries });
}

/**
 * Records the last contact of the leader: the mtime of the contact file is what the host reads. The worker directory must exist,
 * which it does once worker_prepare has run.
 */
export function touchContact(workerId: string): void {
  writeFileSync(join(remoteWorkerDir(workerId), 'contact'), '');
}

/** Whether the worktree of a worker is complete: git created it and the host marked it ready. */
export function isWorktreeReady(workerId: string): boolean {
  const dir = remoteWorkerDir(workerId);
  return existsSync(join(dir, 'worktree')) && existsSync(join(dir, WORKTREE_READY_MARKER));
}

/** Marks the worktree of a worker as complete. Called only after git has created the worktree. */
export function markWorktreeReady(workerId: string): void {
  writeFileSync(join(remoteWorkerDir(workerId), WORKTREE_READY_MARKER), '');
}

/** Remote workers run their agent with the full rights of the account, so the host ceiling must be bypassPermissions. */
export function requireWorkerCeiling(): void {
  if (readCeiling() !== 'bypassPermissions') {
    throw new RemoteError('worker_needs_bypass_ceiling', 'remote-ceiling.json must be bypassPermissions to run a remote worker');
  }
}

/**
 * Runs `fn` while holding the lock of one worker. Another operation on the same worker waits up to LOCK_TIMEOUT_MS, then fails with
 * worker_conflict. Errors of `fn` reach the caller unchanged. The lock file sits beside the worker directory, so removing that
 * directory does not recreate it for an operation that waits.
 */
export async function withWorkerLock<T>(workerId: string, fn: () => T | Promise<T>): Promise<T> {
  const lockPath = join(remoteWorkersDir(), `${checkedWorkerId(workerId)}.start.lock`);
  mkdirSync(remoteWorkersDir(), { recursive: true, mode: DIR_MODE });
  const handle = await acquireFileLock(lockPath, { timeoutMs: LOCK_TIMEOUT_MS });
  if (handle === null) throw new RemoteError('worker_conflict', 'another operation on this worker is still running; try again');
  try {
    return await fn();
  } finally {
    releaseFileLock(handle);
  }
}

/**
 * A new path for bytes that move through the host before they are placed: a file in remote-workers/.incoming. Staged files older
 * than an hour were left by an operation that did not finish, so they are removed first.
 */
export function stagingPath(): string {
  const dir = join(remoteWorkersDir(), '.incoming');
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const cutoff = Date.now() - STAGING_MAX_AGE_MS;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(dir, entry.name);
    // Another operation may remove its file after readdir; a file that is gone has nothing left to clean.
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat !== undefined && stat.mtimeMs < cutoff) rmSync(path, { force: true });
  }
  return join(dir, randomUUID());
}
