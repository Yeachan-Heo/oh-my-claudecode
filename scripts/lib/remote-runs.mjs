/* global process */
// Shared state of the remote task runner on the host that runs the tasks: the config root, the trusted workspaces,
// the permission ceiling and the run slots of each grant. scripts/remote-serve.mjs and `omc remote` both use it.
// The files live in the OMC config root, the same root as getGlobalOmcConfigRoot() in src/utils/paths.ts.

import { randomUUID } from 'crypto';
import { closeSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { isAbsolute, join, relative, sep } from 'path';
import { compareStartIdentity, recordedStartIdentity } from './state-lock.mjs';
import { atomicWriteFileSync, getStateFileLockFailureKind, getStateFileLockFailureMessage, withStateFileLockSync } from './atomic-write.mjs';

/** Run slots per grant. A run holds one slot until it settles. */
export const REMOTE_SLOT_LIMIT = 16;
/** A slot file that does not parse and is younger than this is a write in progress; an older one was left by a crash. */
const PENDING_SLOT_MS = 60_000;
/** A takeover lock older than this was left by a crashed taker and is removed. The lock is held for a few file operations. */
const TAKEOVER_LOCK_STALE_MS = 10_000;
/** A taker that finds the takeover lock held by another taker waits this long, checking every TAKEOVER_LOCK_RETRY_MS, before it skips the slot. */
const TAKEOVER_LOCK_WAIT_MS = 1_500;
const TAKEOVER_LOCK_RETRY_MS = 25;
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
export const GRANT_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Permission modes, least permissive first. A request above the ceiling is lowered to it. */
const PERMISSION_RANK = { plan: 0, default: 1, acceptEdits: 2, bypassPermissions: 3 };
export const PERMISSION_MODES = Object.keys(PERMISSION_RANK);

/** Request operations. task starts a run; overview reads the attention overview of this host. */
export const REMOTE_OPS = ['task', 'overview'];

/** Request names of the remote worker operations. A grant runs them only with its worker permission, never with task or overview. */
export const WORKER_OPS = new Set([
  'worker_probe',
  'worker_put',
  'worker_prepare',
  'worker_state',
  'worker_start',
  'worker_sync',
  'worker_get',
  'worker_stop',
]);

/** The permissions a grant entry may list: the request operations, and worker for the worker operations. */
export const GRANT_OPS = [...REMOTE_OPS, 'worker'];

/** A failure with the code the remote caller sees, for example workspace_not_trusted or grant_limit. */
export class RemoteError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The config root: OMC_HOME, else the XDG config root on Linux, else ~/.omc (macOS and Windows). */
export function remoteRoot() {
  const explicit = process.env.OMC_HOME?.trim();
  if (explicit) return explicit;
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const home = process.platform === 'win32' ? (process.env.USERPROFILE || process.env.HOME || homedir()) : (process.env.HOME || homedir());
    return join(home, '.omc');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'omc');
}

function readJsonFile(path, fallback, code) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) throw new RemoteError(code, `${path} is not valid JSON`);
    throw error;
  }
}

/** The permission mode a run gets: the requested mode, lowered to the ceiling when the ceiling ranks lower. */
export function permissionAtMost(requested, ceiling) {
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[ceiling] ? requested : ceiling;
}

/** The ceiling of this host. A missing file means `default`. An unknown mode is an error, never a wider default. */
export function readCeiling() {
  const data = readJsonFile(join(remoteRoot(), 'remote-ceiling.json'), { permission_mode: 'default' }, 'ceiling_invalid');
  const mode = data?.permission_mode;
  if (!Object.hasOwn(PERMISSION_RANK, mode)) {
    throw new RemoteError(
      'ceiling_invalid',
      'remote-ceiling.json needs a permission_mode of plan, default, acceptEdits or bypassPermissions',
    );
  }
  return mode;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function grantsInvalid() {
  return new RemoteError('grants_invalid', 'remote-grants.json needs an object whose entries are { "ops": [...] } with task, overview or worker in ops');
}

/** The entries of remote-grants.json. A missing file has none; a malformed one is an error, never a wider grant. */
function readGrants() {
  const data = readJsonFile(join(remoteRoot(), 'remote-grants.json'), {}, 'grants_invalid');
  if (!isPlainObject(data)) throw grantsInvalid();
  for (const entry of Object.values(data)) {
    if (!isPlainObject(entry) || !Array.isArray(entry.ops) || !entry.ops.every((op) => GRANT_OPS.includes(op))) throw grantsInvalid();
  }
  return data;
}

function writeGrants(grants) {
  atomicWriteFileSync(join(remoteRoot(), 'remote-grants.json'), `${JSON.stringify(grants, null, 2)}\n`);
}

/** The operations remote-grants.json lists for a grant, or undefined when it has no entry for the grant. */
export function explicitGrantOps(grant) {
  const grants = readGrants();
  return Object.hasOwn(grants, grant) ? grants[grant].ops : undefined;
}

/** The operations a grant may run. Without an entry a grant may run task only, as before overview existed. */
export function allowedOps(grant) {
  return explicitGrantOps(grant) ?? ['task'];
}

/**
 * Runs `change` on remote-grants.json under the lock of that file, so a read-modify-write of two commands cannot overwrite each
 * other. Throws when the lock is not taken: nothing is written over a change that holds the lock.
 */
function changeGrants(change) {
  mkdirSync(remoteRoot(), { recursive: true });
  const locked = withStateFileLockSync(join(remoteRoot(), 'remote-grants.json'), change);
  if (locked.acquired) return locked.value;
  if (locked.callbackRan) throw new RemoteError('grants_locked', 'remote-grants.json was changed, but its lock could not be released; check the file');
  // A busy lock is the only failure that a repeat of the command can fix. Any other failure is reported as it is.
  if (getStateFileLockFailureKind() === 'contention') throw new RemoteError('grants_locked', 'remote-grants.json is locked by another change; nothing was changed, run the command again');
  throw new RemoteError('grants_lock_failed', `${getStateFileLockFailureMessage()} remote-grants.json was not changed.`);
}

/** Allows or denies one operation of a grant. The entry is the full list, so it is written as a whole. Returns that list. */
export function setGrantOp(grant, op, allowed) {
  return changeGrants(() => {
    const grants = readGrants();
    const current = Object.hasOwn(grants, grant) ? grants[grant].ops : ['task'];
    const ops = GRANT_OPS.filter((name) => (name === op ? allowed : current.includes(name)));
    writeGrants({ ...grants, [grant]: { ops } });
    return ops;
  });
}

/**
 * Takes away what a grant got beyond task. An entry left with task alone is removed, so the grant is back to its default;
 * an entry left with nothing is kept as an empty list, so the grant may not run task either. Returns whether it changed.
 */
export function dropGrantOps(grant) {
  return changeGrants(() => {
    const grants = readGrants();
    if (!Object.hasOwn(grants, grant)) return false;
    const ops = grants[grant].ops;
    const kept = ops.filter((name) => name === 'task');
    if (kept.length === ops.length) return false;
    if (kept.length === 0) writeGrants({ ...grants, [grant]: { ops: [] } });
    else writeGrants(Object.fromEntries(Object.entries(grants).filter(([name]) => name !== grant)));
    return true;
  });
}

/** Whether `path` is `root` or lies inside it. Both paths are real paths. */
export function isInside(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The real paths of the trusted workspaces. A listed path that does not exist is skipped. */
function trustedRoots() {
  const list = readJsonFile(join(remoteRoot(), 'remote-workspaces.json'), [], 'workspaces_invalid');
  if (!Array.isArray(list) || !list.every((item) => typeof item === 'string' && isAbsolute(item))) {
    throw new RemoteError('workspaces_invalid', 'remote-workspaces.json must be a JSON array of absolute paths');
  }
  return list.flatMap((item) => {
    try {
      return [realpathSync(item)];
    } catch {
      return [];
    }
  });
}

/** Whether the workspace is on the trusted list, or inside a listed workspace, after symlinks are resolved. */
export function isTrustedWorkspace(workspace) {
  let real;
  try {
    real = realpathSync(workspace);
  } catch {
    return false;
  }
  return trustedRoots().some((root) => isInside(root, real));
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * How the run of a slot record stands now: 'gone' (its pid is not alive), 'same' (it is the process that wrote the record),
 * 'other' (its pid belongs to another process now) or 'unknown' (no start identity was recorded, or none is readable now).
 */
function runIdentity(record) {
  if (!pidAlive(record.pid)) return 'gone';
  return compareStartIdentity(record.pid, record.pidStart);
}

/**
 * A run holds its slot while it is the process that wrote the record, and also while its identity cannot be checked: its pid
 * may still be that run, so the slot is not freed. Such a run is never signalled by a revoke; it is reported instead.
 */
function runnerAlive(record) {
  const identity = runIdentity(record);
  return identity === 'same' || identity === 'unknown';
}

function runsDir(grant) {
  return join(remoteRoot(), 'remote-runs', grant);
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function removeQuietly(path) {
  try {
    unlinkSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** The text of a slot file, or null when there is none. */
function readSlotText(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function isFreshWrite(path) {
  try {
    return Date.now() - statSync(path).mtimeMs < PENDING_SLOT_MS;
  } catch {
    return false;
  }
}

/** The record a slot file holds: null when the slot is free, { pending: true } while a write is in progress. */
function slotRecord(path, text) {
  if (text === null) return null;
  try {
    const record = JSON.parse(text);
    return typeof record === 'object' && record !== null ? record : null;
  } catch {
    return isFreshWrite(path) ? { pending: true } : null;
  }
}

function readSlot(path) {
  return slotRecord(path, readSlotText(path));
}

function slotHeld(record) {
  if (record === null) return false;
  return record.pending === true || runnerAlive(record);
}

function heldSlots(grant) {
  const dir = runsDir(grant);
  return safeReaddir(dir).filter((file) => /^slot-\d+\.json$/.test(file) && slotHeld(readSlot(join(dir, file)))).length;
}

/** The slots of the grant that no live run holds. */
export function freeSlots(grant) {
  return REMOTE_SLOT_LIMIT - heldSlots(grant);
}

/**
 * Creates a slot file that already holds its full text: the text is written to a staging file and linked into place,
 * so no reader sees a partial record. Returns false when the slot file exists.
 */
function createSlot(path, text) {
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(staging, text, { mode: 0o600 });
    linkSync(staging, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    removeQuietly(staging);
  }
}

/** Removes a dead slot only while it still holds the text that was read, so a run that took it meanwhile keeps it. */
function removeIfUnchanged(path, text) {
  if (text !== null && readSlotText(path) === text) removeQuietly(path);
}

/** Blocks the process for `ms`. acquireSlot is synchronous, so a wait for a takeover lock cannot use the event loop. */
function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Removes a stale takeover lock only while it is still the file that was seen as stale. A lock that another taker
 * replaced since then is kept.
 */
function removeStaleLock(lock, seen) {
  let current;
  try {
    current = statSync(lock);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (current.ino === seen.ino && current.mtimeMs === seen.mtimeMs) removeQuietly(lock);
}

/**
 * One attempt at the takeover lock of a grant, an exclusive file created with `wx`. Returns false when another taker
 * holds a fresh lock. A lock older than TAKEOVER_LOCK_STALE_MS is removed first, since its taker crashed.
 */
function tryTakeTakeoverLock(dir) {
  const lock = join(dir, 'takeover.lock');
  for (let tries = 0; tries < 2; tries += 1) {
    try {
      closeSync(openSync(lock, 'wx'));
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let seen;
      try {
        seen = statSync(lock);
      } catch (statError) {
        if (statError.code === 'ENOENT') continue;
        throw statError;
      }
      if (Date.now() - seen.mtimeMs < TAKEOVER_LOCK_STALE_MS) return false;
      removeStaleLock(lock, seen);
    }
  }
  return false;
}

/** Takes the takeover lock of a grant. While another taker holds it, retries until `deadline`; false when the wait ends first. */
function takeTakeoverLock(dir, deadline) {
  for (;;) {
    if (tryTakeTakeoverLock(dir)) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(TAKEOVER_LOCK_RETRY_MS);
  }
}

/** The start identity of this run's pid, read a few times since a read can fail transiently. Null when it cannot be read. */
function ownStartIdentity(pid) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const identity = recordedStartIdentity(pid);
    if (identity !== null) return identity;
    sleepSync(100);
  }
  return null;
}

/**
 * Takes the first free slot of the grant and writes `record` into it, with the start time of its pid. Returns the slot
 * path, or undefined when every slot is held by a live run. A slot whose run has died is taken over under the grant's
 * takeover lock: the read, the check, the removal and the new link happen while no other taker can take the same slot.
 * A takeover lock held by another taker is waited for, up to TAKEOVER_LOCK_WAIT_MS in all; a slot whose lock is still
 * held when the wait ends is skipped.
 */
export function acquireSlot(grant, record) {
  const dir = runsDir(grant);
  mkdirSync(dir, { recursive: true });
  const pidStart = ownStartIdentity(record.pid);
  if (pidStart === null) {
    throw new RemoteError('identity_unreadable', 'the start identity of this process cannot be read, so its run slot cannot be recorded; the run is not started');
  }
  const text = JSON.stringify({ ...record, pidStart });
  const deadline = Date.now() + TAKEOVER_LOCK_WAIT_MS;
  for (let index = 0; index < REMOTE_SLOT_LIMIT; index += 1) {
    const path = join(dir, `slot-${index}.json`);
    if (createSlot(path, text)) return path;
    // Identities are read before the takeover lock is taken; under the lock only the record text is compared.
    const judged = readSlotText(path);
    if (slotHeld(slotRecord(path, judged))) continue;
    if (!takeTakeoverLock(dir, deadline)) continue;
    try {
      // A dead run stays dead (a pid does not come back as the same process), so the judgement holds while the record is unchanged.
      if (readSlotText(path) === judged) {
        removeIfUnchanged(path, judged);
        if (createSlot(path, text)) return path;
      }
    } finally {
      removeQuietly(join(dir, 'takeover.lock'));
    }
  }
  return undefined;
}

/** Releases a slot this run took: the file is removed only while it still holds the record of run `id`. */
export function releaseSlot(path, id) {
  if (path === undefined) return;
  const record = readSlot(path);
  if (record !== null && record.id === id) removeQuietly(path);
}

/**
 * The live runs of one grant, or of every grant when `grant` is undefined. Runs that are still starting are left out. Runs whose
 * identity cannot be checked are listed as well: they hold their slot.
 */
export function listLiveRuns(grant) {
  const grants = grant === undefined ? safeReaddir(join(remoteRoot(), 'remote-runs')).filter((name) => GRANT_PATTERN.test(name)) : [grant];
  const runs = [];
  for (const name of grants) {
    const dir = runsDir(name);
    for (const file of safeReaddir(dir)) {
      if (!/^slot-\d+\.json$/.test(file)) continue;
      const record = readSlot(join(dir, file));
      if (record !== null && record.pending !== true && runnerAlive(record)) runs.push({ grant: name, ...record });
    }
  }
  return runs;
}

/**
 * Stops the live runs of a grant: a SIGTERM to each run's remote runner, which stops its claude process. The identity is read
 * again right before each signal. A run whose identity cannot be read is not signalled: it is returned in `unstopped` with its
 * pid and the reason, so the operator can stop that process by hand. Returns { stopped, unstopped }.
 */
export function revokeGrant(grant) {
  let stopped = 0;
  const unstopped = [];
  for (const run of listLiveRuns(grant)) {
    const identity = runIdentity(run);
    if (identity === 'unknown') {
      unstopped.push({ pid: run.pid, id: run.id, reason: 'its start identity cannot be read, so it was not signalled' });
      continue;
    }
    // gone or other: the run ended, or its pid now belongs to another process, so nothing is signalled.
    if (identity !== 'same') continue;
    try {
      process.kill(run.pid, 'SIGTERM');
      stopped += 1;
    } catch {
      // The run ended while the list was read.
    }
  }
  return { stopped, unstopped };
}
