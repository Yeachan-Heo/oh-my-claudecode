import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { randomUUID } from 'crypto';
import { spawnSync } from 'child_process';
import { readRegularFile } from './regular-file.mjs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const SQLITE_NATIVE_BINDING = 'better_sqlite3.node';
const SQLITE_NATIVE_BINDING_REMEDIATION =
  'Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.';
let Database = null;
let sqliteBindingLoadError = null;
// A database that fails to open for another reason; scoped to one acquisition so
// later locks in this process still validate their sidecars.
let openBackendError = null;

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function nativeBindingDiagnostic(detail) {
  const normalizedDetail = detail?.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim().slice(0, 240);
  const suffix = normalizedDetail ? ` Loader error: ${normalizedDetail}` : '';
  return `better-sqlite3 native binding (${SQLITE_NATIVE_BINDING}) is unavailable. State mutation is using the file-lock fallback. ${SQLITE_NATIVE_BINDING_REMEDIATION}${suffix}`;
}

function isNativeBindingError(error) {
  return /better[_-]sqlite3(?:\.node)?|bindings(?:\.js)?|MODULE_NOT_FOUND|NODE_MODULE_VERSION|did not self-register|Could not locate the bindings file/i.test(errorMessage(error));
}

try {
  const loaded = require('better-sqlite3');
  const candidate = typeof loaded === 'function' ? loaded : loaded?.default;
  if (typeof candidate !== 'function') throw new Error('better-sqlite3 did not export a Database constructor');
  Database = candidate;
} catch (error) {
  sqliteBindingLoadError = nativeBindingDiagnostic(errorMessage(error));
}

const localLocks = new Map();
const recoveryLocks = new Map();
// Pre-upgrade PostToolUseFailure locks contain only a PID and timestamp.
const LEGACY_PROCESS_START_UNCERTAINTY_MS = { linux: 1000, darwin: 1000, win32: 1 };
let linuxClockTicksPerSecond;
let ownIdentityCache = null;
let lastLockFailure = null;
let lastLockFailureDetail = null;

function wallClockNowMs(testHooks) {
  return typeof testHooks?.nowMs === 'function' ? testHooks.nowMs() : Date.now();
}

function startProcessIdentity(pid, timeoutMs, testHooks) {
  return typeof testHooks?.processStartIdentity === 'function'
    ? testHooks.processStartIdentity(pid, timeoutMs)
    : processStartIdentity(pid, timeoutMs);
}

function ownProcessStartIdentity(timeoutMs = 3000, testHooks) {
  if (ownIdentityCache === null) ownIdentityCache = startProcessIdentity(process.pid, timeoutMs, testHooks);
  return ownIdentityCache;
}

function writeAllSync(fd, content, label) {
  const bytes = Buffer.from(content, 'utf8');
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (!Number.isInteger(written) || written <= 0) throw new Error(`${label} made no progress`);
    offset += written;
  }
  if (fstatSync(fd).size !== bytes.length) throw new Error(`${label} size verification failed`);
}

export function processStartIdentity(pid, timeoutMs = 3000) {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(pid)) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const fields = end < 0 ? [] : stat.slice(end + 2).trim().split(/\s+/);
      return fields[19] && /^\d+$/.test(fields[19]) ? fields[19] : null;
    } catch (error) {
      return error?.code === 'ENOENT' ? 'absent' : null;
    }
  }
  if (process.platform === 'darwin') {
    if (timeoutMs <= 0) return null;
    try {
      // lstart carries no zone: read it in UTC and parse it as UTC, so the epoch does not shift in the repeated hour of a DST fall-back.
      const result = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8', timeout: Math.max(1, Math.min(2000, Math.floor(timeoutMs))), env: { ...process.env, ...PS_START_ENV },
      });
      if (result.status === 0 && result.stdout) {
        const time = new Date(`${result.stdout.trim()} UTC`).getTime();
        if (!Number.isNaN(time)) return String(time);
      }
    } catch {}
  }
  if (process.platform === 'win32') {
    if (timeoutMs <= 0) return null;
    try {
      const result = spawnSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p -and $p.StartTime) { $p.StartTime.ToUniversalTime().Ticks }`,
      ], { encoding: 'utf8', timeout: Math.max(1, Math.min(3000, Math.floor(timeoutMs))), windowsHide: true });
      const ticks = result.status === 0 ? result.stdout.trim().match(/^\d+$/)?.[0] : null;
      if (ticks) return `ticks:${ticks}`;
    } catch {}
  }
  try {
    process.kill(pid, 0);
    return null;
  } catch (error) {
    return error?.code === 'ESRCH' ? 'absent' : null;
  }
}

// The ps lstart text is rendered in the zone and locale of the process that runs ps. Reading it with both fixed gives every process
// the same text for the same process.
const PS_START_ENV = { LC_ALL: 'C', TZ: 'UTC' };

function psStartText(pid, env) {
  const ps = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env });
  const out = ps.status === 0 ? ps.stdout.trim() : '';
  return out === '' ? null : out;
}

/**
 * The start identity that the Chrome launcher and the remote runner record for a pid. On Windows it is processStartIdentity.
 * On Linux it is field 22 of /proc/<pid>/stat. Elsewhere it is the ps lstart text read in UTC, so every process reads the same text.
 * Null when the identity cannot be read, or the process is gone.
 */
export function recordedStartIdentity(pid) {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(pid)) return null;
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const identity = processStartIdentity(pid);
    return identity === 'absent' ? null : identity;
  }
  if (process.platform === 'linux') {
    // Linux records field 22 of /proc only. ps would give date text that never equals that number, so a readable record would
    // look like another process; an unreadable /proc entry is unknown.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 22 is the start time; the fields after the command name start at its closing parenthesis.
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || null;
    } catch {
      return null;
    }
  }
  return psStartText(pid, { ...process.env, ...PS_START_ENV });
}

/**
 * How the process `pid` compares with the start identity `recorded` for it: 'same', 'other' (another process holds the pid now),
 * or 'unknown' (no identity was recorded, or none can be read now, so the process is neither confirmed nor ruled out). Callers
 * check that the pid is alive first.
 */
export function compareStartIdentity(pid, recorded) {
  if (typeof recorded !== 'string' || recorded === '') return 'unknown';
  const current = recordedStartIdentity(pid);
  if (current === null) return 'unknown';
  if (current === recorded) return 'same';
  // A record written before the text was read in UTC holds the text of the zone and locale of its writer. This process still reads
  // that text when it runs in the same zone and locale.
  if (process.platform !== 'linux' && process.platform !== 'win32' && psStartText(pid, process.env) === recorded) return 'same';
  return 'other';
}

function mutationDbPath(lockPath) {
  let current = dirname(lockPath);
  while (basename(current) !== 'state') {
    const parent = dirname(current);
    if (parent === current) return join(dirname(lockPath), '.state-mutation-locks.db');
    current = parent;
  }
  return join(current, '.state-mutation-locks.db');
}

function canonicalKey(lockPath) {
  try { return resolve(realpathSync(dirname(lockPath)), basename(lockPath)); }
  catch { return resolve(lockPath); }
}

function stateFileLockingTestOverride() {
  if (process.env.NODE_ENV !== 'test') return null;
  return process.env.OMC_TEST_FLOCK_AVAILABLE === '0' || process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1'
    ? false
    : null;
}

function readOwner(path) {
  try {
    const value = JSON.parse(readRegularFile(path));
    const pid = value.pid;
    if (value.version === undefined && Number.isSafeInteger(pid) && pid > 0 && Number.isFinite(value.timestamp)) {
      return { version: 0, pid, timestamp: value.timestamp };
    }
    if (
      value.version !== 1 || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof value.processStart !== 'string' || !/^\S+$/.test(value.processStart) ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) ||
      typeof value.nonce !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.nonce)
    ) return null;
    return value;
  } catch (error) {
    return error?.code === 'ENOENT' ? 'absent' : null;
  }
}

function ownerLive(owner, timeoutMs = 3000, testHooks) {
  if (owner.version === 0) {
    const identity = startProcessIdentity(owner.pid, timeoutMs, testHooks);
    if (identity === 'absent') return false;
    if (identity === null) return null;
    const startedAt = processStartTimestamp(owner.pid, identity);
    if (startedAt === null) return null;
    const uncertainty = LEGACY_PROCESS_START_UNCERTAINTY_MS[process.platform];
    if (uncertainty === undefined) return null;
    // The process-start probes have bounded precision; only a later start
    // beyond that uncertainty proves PID reuse.
    return startedAt - owner.timestamp <= uncertainty;
  }
  const current = startProcessIdentity(owner.pid, timeoutMs, testHooks);
  return current === null ? null : current === 'absent' ? false : current === owner.processStart;
}

function processStartTimestamp(pid, expectedIdentity) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const end = stat.lastIndexOf(')');
      const fields = end < 0 ? [] : stat.slice(end + 2).trim().split(/\s+/);
      const startTicks = fields[19];
      if (!startTicks || startTicks !== expectedIdentity) return null;
      const bootTimeSeconds = Number(readFileSync('/proc/stat', 'utf8').match(/^btime\s+(\d+)$/m)?.[1]);
      if (!Number.isFinite(bootTimeSeconds)) return null;
      if (linuxClockTicksPerSecond === undefined) {
        const result = spawnSync('getconf', ['CLK_TCK'], {
          encoding: 'utf8', timeout: 250, windowsHide: true,
          env: { ...process.env, LC_ALL: 'C' },
        });
        const ticks = result.status === 0 ? Number(result.stdout.trim()) : NaN;
        // Linux procfs reports USER_HZ, which is 100 on supported Linux ABIs.
        // Keep legacy-lock migration functional on minimal hosts without getconf.
        linuxClockTicksPerSecond = Number.isSafeInteger(ticks) && ticks > 0 ? ticks : 100;
      }
      // /proc/stat's btime avoids reconstructing an epoch from mutable wall
      // time. Its one-second precision is reflected in the tolerance above.
      return bootTimeSeconds * 1000 + Number(startTicks) * 1000 / linuxClockTicksPerSecond;
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin') {
    const startedAt = Number(expectedIdentity);
    return Number.isFinite(startedAt) ? startedAt : null;
  }
  if (process.platform === 'win32') {
    const ticks = expectedIdentity.match(/^ticks:(\d+)$/)?.[1];
    if (!ticks) return null;
    try {
      return Number(BigInt(ticks) - 621355968000000000n) / 10000;
    } catch {
      return null;
    }
  }
  return null;
}

function sameOwner(left, right) {
  if (left?.version === 0 || right?.version === 0) {
    return left?.version === 0 && right?.version === 0 && left.pid === right.pid && left.timestamp === right.timestamp;
  }
  return Boolean(left && right && left.pid === right.pid && left.processStart === right.processStart && left.nonce === right.nonce);
}

// BigInt ids: NTFS file IDs exceed 2^53 once the MFT sequence number reaches
// 32, and a Number ino rounds distinct files onto the same value.
function ownerArtifactIdentity(path) {
  try {
    const stats = statSync(path, { bigint: true });
    return stats.isFile() ? { dev: stats.dev, ino: stats.ino } : null;
  } catch {
    return null;
  }
}

/** Mirrors sameFileIdentity in src/lib/atomic-write.ts: ino always, dev unless win32 reports 0 (#4156). */
function sameArtifactIdentity(a, b) {
  if (a.ino !== b.ino) return false;
  if (process.platform === 'win32' && (a.dev === 0n || b.dev === 0n)) return true;
  return a.dev === b.dev;
}

/** Remove only the exact dead publication that was inspected. */
function reclaimDeadOwner(path, observed, identity) {
  const quarantinePath = `${path}.reclaim.${process.pid}.${randomUUID()}`;
  // The liveness verdict can be seconds old (the win32 probe spawns PowerShell),
  // and the identity alone cannot tell a replacement apart when its inode reuses
  // the old one (or when the identity was captured after the probe). Renaming a
  // live replacement into quarantine opens a window in which a third contender
  // publishes, leaving two holders. Re-verify the exact artifact, owner record
  // AND file identity, immediately before the rename. Bracketing the read with
  // two stats binds the record that was read to the identity that was checked.
  const before = ownerArtifactIdentity(path);
  const current = readOwner(path);
  const after = ownerArtifactIdentity(path);
  if (current === 'absent' || !current || !sameOwner(current, observed) ||
      !before || !after || !sameArtifactIdentity(before, identity) || !sameArtifactIdentity(after, identity)) {
    return 'changed';
  }
  try {
    renameSync(path, quarantinePath);
  } catch (error) {
    return error?.code === 'ENOENT' ? 'changed' : 'failed';
  }

  let moved = null;
  let movedIdentity = null;
  try {
    moved = readOwner(quarantinePath);
    movedIdentity = ownerArtifactIdentity(quarantinePath);
    if (moved !== 'absent' && moved && movedIdentity &&
        sameArtifactIdentity(movedIdentity, identity) &&
        sameOwner(moved, observed)) {
      try {
        unlinkSync(quarantinePath);
        return 'removed';
      } catch {}
    }
  } catch {}

  // A replacement owner must survive. Restore the moved artifact only when no
  // newer publication has already claimed the final pathname.
  try {
    publishOwnerFile(quarantinePath, path, readFileSync(quarantinePath, 'utf8'));
    try { unlinkSync(quarantinePath); } catch {}
  } catch {}
  return 'changed';
}

// Some file systems (DrvFs, exFAT, some network shares) refuse hard links; libuv reports FAT and exFAT as EISDIR. There the owner
// file is published by an exclusive open of the final path. EEXIST from that open is the same
// "held" answer linkSync gives, so callers keep their existing contention handling.
const NO_HARDLINK_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'EISDIR']);

export function publishOwnerFile(tempPath, path, content) {
  try {
    linkSync(tempPath, path);
    return;
  } catch (error) {
    if (!NO_HARDLINK_CODES.has(error?.code)) throw error;
  }
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeAllSync(fd, content, 'lock owner publication');
    fsyncSync(fd);
    closeSync(fd);
  } catch (error) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(path); } catch {}
    throw error;
  }
}

// An empty lock artifact younger than this is still being written by its publisher.
const EMPTY_LOCK_GRACE_MS = 5000;

/** True for an empty lock artifact created moments ago: its publisher has not written the owner record yet, so it is not abandoned. */
function isFreshEmptyLockArtifact(path, testHooks) {
  try {
    const stats = statSync(path);
    return stats.isFile() && stats.size === 0 && wallClockNowMs(testHooks) - stats.mtimeMs < EMPTY_LOCK_GRACE_MS;
  } catch {
    return false;
  }
}

/** True when the lock file no longer exists: it was removed after its owner record was read, so the lock is free now. */
function lockArtifactGone(path) {
  try {
    statSync(path);
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

/** Refusal text for a lock file with no valid owner record that is not a fresh empty publication. */
function invalidLockRefusal(path) {
  return `lock file ${path} has no valid owner record and is not a fresh empty publication. Remove this file by hand to unblock the state write.`;
}

function publishOwner(path, owner) {
  const tempPath = `${path}.${owner.pid}.${owner.nonce}.tmp`;
  let fd;
  try {
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(tempPath, 'wx', 0o600);
    writeAllSync(fd, JSON.stringify(owner), 'lock owner publication');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    publishOwnerFile(tempPath, path, JSON.stringify(owner));
    try {
      unlinkSync(tempPath);
    } catch (error) {
      const code = error?.code;
      if (code !== 'EPERM' && code !== 'EBUSY') throw error;
    }
    return true;
  } catch {
    try { if (fd !== undefined) closeSync(fd); } catch {}
    try { unlinkSync(tempPath); } catch {}
    return false;
  }
}

function openMutationDb(lockPath, bypassTestOverride = false, busyTimeoutMs = 2000) {
  // The flock simulation describes a host without the external flock binary,
  // not a host without SQLite. A caller that explicitly opts out of the
  // simulation (the emergency recovery claim) must still get the SQLite
  // backend, otherwise it retries into an 'unverifiable' failure and recovery
  // reports false with a perfectly healthy binding.
  if ((!bypassTestOverride && stateFileLockingTestOverride() === false) || !Database) return null;
  let db = null;
  try {
    const dbPath = mutationDbPath(lockPath);
    for (const sidecar of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
      try {
        const stats = lstatSync(sidecar);
        if (!stats.isFile() || stats.nlink !== 1) return null;
      } catch (error) {
        if (error?.code !== 'ENOENT') return null;
      }
    }
    db = new Database(dbPath);
    const timeout = Number.isFinite(busyTimeoutMs) ? Math.max(0, Math.floor(busyTimeoutMs)) : 2000;
    db.pragma(`busy_timeout = ${timeout}`);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
    return db;
  } catch (error) {
    if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED') {
      try { db?.close(); } catch {}
      recordFailure('contention');
      return null;
    }
    const native = isNativeBindingError(error);
    const detail = native
      ? errorMessage(error)
      : `SQLite backend initialization failed: ${errorMessage(error)}`;
    if (native) sqliteBindingLoadError = nativeBindingDiagnostic(detail);
    else openBackendError = nativeBindingDiagnostic(detail);
    try { db?.close(); } catch {}
    return null;
  }
}

function recordFailure(kind, detail) {
  lastLockFailure = kind;
  lastLockFailureDetail = detail || null;
}

export function getStateFileLockDiagnostic() {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
    sqliteBindingLoadError = nativeBindingDiagnostic('simulated native binding load failure');
  }
  return sqliteBindingLoadError || openBackendError;
}

export function getStateFileLockFailureMessage() {
  const binding = getStateFileLockDiagnostic();
  if (lastLockFailureDetail) return lastLockFailureDetail;
  if (lastLockFailure === 'contention') {
    return binding
      ? `State mutation lock contention prevented the file-lock fallback. ${binding}`
      : 'State mutation lock contention prevented acquisition.';
  }
  if (lastLockFailure === 'unverifiable') {
    return binding
      ? `${binding} The file-lock fallback metadata could not be verified.`
      : 'State mutation lock metadata could not be verified.';
  }
  return binding || 'state mutation lock unavailable';
}

export function getStateFileLockFailureKind() {
  return lastLockFailure;
}

export function isStateFileLockingSupported() {
  // The owner-file fallback is a real exclusive backend, so callers must not
  // downgrade to an unlocked read when SQLite is unavailable.
  return true;
}

/**
 * Whether exclusive acquisition can be relied on right now. This is a
 * different question from "is any locking backend present": the flock
 * simulation used by the pre-SQLite fallback tests describes a host where an
 * exclusive-required caller has no backend to fail closed against, while
 * emergency recovery still has SQLite. Callers that authenticate state before
 * acting on it (cancel-signal validation) must ask this one.
 */
export function isExclusiveStateLockingAvailable() {
  const override = stateFileLockingTestOverride();
  return override !== null ? override : true;
}

function remainingOperationTimeoutMs(deadline) {
  return deadline === null ? Infinity : Math.max(0, Number(deadline - process.hrtime.bigint()) / 1_000_000);
}

function boundedBusyTimeoutMs(timeoutMs, operationDeadline) {
  const configuredTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(0, Math.floor(timeoutMs)) : 2000;
  return Math.min(configuredTimeoutMs, Math.floor(remainingOperationTimeoutMs(operationDeadline)));
}

/**
 * Reacquire the write transaction after an out-of-transaction owner probe. The
 * probe consumed part of the operation budget, so the busy timeout is rebounded
 * to what remains. False means the deadline has already passed; a busy timeout
 * throws SQLITE_BUSY to the caller's retry handling.
 */
function beginWithinDeadline(db, busyTimeoutMs, operationDeadline) {
  if (remainingOperationTimeoutMs(operationDeadline) <= 0) return false;
  db.pragma(`busy_timeout = ${boundedBusyTimeoutMs(busyTimeoutMs, operationDeadline)}`);
  db.exec('BEGIN IMMEDIATE');
  return true;
}

function remainingProcessProbeMs(deadline, operationDeadline = null, testHooks) {
  return Math.max(0, Math.min(deadline - wallClockNowMs(testHooks), remainingOperationTimeoutMs(operationDeadline)));
}

function processProbeDeadlineAfter(timeoutMs, testHooks) {
  const durationMs = Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 3000;
  return wallClockNowMs(testHooks) + durationMs;
}

function operationDeadlineAfter(timeoutMs) {
  if (!Number.isFinite(timeoutMs)) return null;
  return process.hrtime.bigint() + BigInt(Math.floor(Math.max(0, timeoutMs) * 1_000_000));
}

function acquireFileLock(lockPath, attempts, processProbeDeadline, operationDeadline, testHooks) {
  // This publication is also checked by SQLite contenders, so mixed backend
  // processes still serialize on one exact owner artifact.
  lastLockFailureDetail = null;
  const key = canonicalKey(lockPath);
  const processStart = ownProcessStartIdentity(remainingProcessProbeMs(processProbeDeadline, operationDeadline, testHooks), testHooks);
  if (!processStart || processStart === 'absent') {
    recordFailure('unverifiable');
    return null;
  }

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (remainingOperationTimeoutMs(operationDeadline) <= 0) {
      recordFailure('contention');
      return null;
    }
    const owner = {
      version: 1,
      pid: process.pid,
      processStart,
      createdAt: new Date().toISOString(),
      nonce: randomUUID(),
    };
    const tempPath = `${lockPath}.${owner.pid}.${owner.nonce}.tmp`;
    let fd;
    try {
      fd = openSync(tempPath, 'wx', 0o600);
      writeAllSync(fd, JSON.stringify(owner), 'lock owner publication');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      publishOwnerFile(tempPath, lockPath, JSON.stringify(owner));
      try { unlinkSync(tempPath); } catch (error) {
        if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error;
      }
      const lock = { backend: 'file', key, path: lockPath, owner, depth: 1, operationDeadline };
      localLocks.set(key, lock);
      recordFailure(null);
      return lock;
    } catch (error) {
      try { if (fd !== undefined) closeSync(fd); } catch {}
      try { unlinkSync(tempPath); } catch {}
      if (error?.code !== 'EEXIST') {
        recordFailure('unverifiable');
        return null;
      }

      // Capture the file identity before the probe. If it changes during the probe,
      // another process has published a replacement lock and we must skip reclamation.
      const identity = ownerArtifactIdentity(lockPath);
      if (!identity) continue;
      const existing = readOwner(lockPath);
      if (existing === 'absent') continue;
      if (!existing && isFreshEmptyLockArtifact(lockPath, testHooks)) {
        // Its publisher has not written the owner record yet: the lock is held, not abandoned.
        recordFailure('contention');
        if (attempt + 1 < attempts) {
          const remainingMs = remainingOperationTimeoutMs(operationDeadline);
          if (remainingMs <= 0) return null;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, Math.floor(remainingMs)));
          continue;
        }
        return null;
      }
      if (!existing && lockArtifactGone(lockPath)) continue;
      if (!existing) {
        // No owner record and not fresh: never reclaimed automatically, a second owner could appear in the gap.
        recordFailure('unverifiable', invalidLockRefusal(lockPath));
        console.error(`[omc-lock] state_mutation_lock_unverifiable: ${lockPath}`);
        return null;
      }
      // Re-verify the identity hasn't changed before probing liveness.
      const recheck = ownerArtifactIdentity(lockPath);
      if (!recheck || !sameArtifactIdentity(recheck, identity)) continue;
      const live = ownerLive(existing, remainingProcessProbeMs(processProbeDeadline, operationDeadline, testHooks), testHooks);
      if (live === null) {
        recordFailure('unverifiable');
        return null;
      }
      if (live) {
        recordFailure('contention');
        if (attempt + 1 < attempts) {
          const remainingMs = remainingOperationTimeoutMs(operationDeadline);
          if (remainingMs <= 0) return null;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, Math.floor(remainingMs)));
          continue;
        }
        return null;
      }
      const reclaimed = reclaimDeadOwner(lockPath, existing, identity);
      if (reclaimed === 'failed') {
        recordFailure('unverifiable');
        return null;
      }
    }
  }
  recordFailure('contention');
  return null;
}

/** Optional deterministic probe hooks are honored only for NODE_ENV=test. */
export function acquireStateFileLockSync(filePath, attempts = 50, requireExclusive = false, bypassTestOverride = false, busyTimeoutMs = 2000, processProbeTimeoutMs = 3000, overallTimeoutMs = Infinity, testHooks) {
  return acquireStateFileLockAtPathSync(`${filePath}.mutation.lock`, attempts, requireExclusive, bypassTestOverride, busyTimeoutMs, processProbeTimeoutMs, overallTimeoutMs, testHooks);
}

export function acquireStateFileLockAtPathSync(lockPath, attempts = 50, requireExclusive = false, bypassTestOverride = false, busyTimeoutMs = 2000, processProbeTimeoutMs = 3000, overallTimeoutMs = Infinity, testHooks) {
  const activeTestHooks = process.env.NODE_ENV === 'test' ? testHooks : undefined;
  return acquireStateFileLockAtPathWithDeadline(
    lockPath,
    attempts,
    requireExclusive,
    bypassTestOverride,
    busyTimeoutMs,
    processProbeDeadlineAfter(processProbeTimeoutMs, activeTestHooks),
    operationDeadlineAfter(overallTimeoutMs),
    activeTestHooks,
  );
}

function acquireStateFileLockAtPathWithDeadline(lockPath, attempts, requireExclusive, bypassTestOverride, busyTimeoutMs, processProbeDeadline, operationDeadline, testHooks) {
  lastLockFailureDetail = null;
  lastLockFailure = null;
  openBackendError = null;
  void requireExclusive;
  if (remainingOperationTimeoutMs(operationDeadline) <= 0) {
    recordFailure('contention');
    return null;
  }
  mkdirSync(dirname(lockPath), { recursive: true });
  const key = canonicalKey(lockPath);
  const held = localLocks.get(key);
  if (held) {
    if (held.depth === 0) {
      // Retained after a deferred release: its budgets belong to the call that deferred it.
      held.busyTimeoutMs = Number.isFinite(busyTimeoutMs) ? Math.max(0, Math.floor(busyTimeoutMs)) : 2000;
      held.operationDeadline = operationDeadline;
    }
    held.depth += 1;
    return held;
  }
  const retryAcquisition = () => {
    const remainingMs = remainingOperationTimeoutMs(operationDeadline);
    if (remainingMs <= 0) {
      recordFailure('contention');
      return null;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, Math.floor(remainingMs)));
    return acquireStateFileLockAtPathWithDeadline(
      lockPath,
      attempts - 1,
      requireExclusive,
      bypassTestOverride,
      busyTimeoutMs,
      processProbeDeadline,
      operationDeadline,
      testHooks,
    );
  };

  if (!bypassTestOverride && stateFileLockingTestOverride() === false) {
    if (process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
      sqliteBindingLoadError = nativeBindingDiagnostic('simulated native binding load failure');
    }
    return acquireFileLock(lockPath, attempts, processProbeDeadline, operationDeadline, testHooks);
  }

  const openBusyTimeoutMs = boundedBusyTimeoutMs(busyTimeoutMs, operationDeadline);
  const openStartedAt = process.hrtime.bigint();
  const db = openMutationDb(lockPath, bypassTestOverride, openBusyTimeoutMs);
  if (!db) {
    // Concurrent first-time setup (journal_mode/CREATE) can return SQLITE_BUSY
    // without running the busy handler; retry that while attempts remain. A BUSY
    // that waited out the busy timeout, or one on the last attempt, is terminal.
    if (lastLockFailure === 'contention') {
      return attempts > 1 && Number(process.hrtime.bigint() - openStartedAt) / 1_000_000 < openBusyTimeoutMs ? retryAcquisition() : null;
    }
    if (sqliteBindingLoadError || openBackendError) return acquireFileLock(lockPath, attempts, processProbeDeadline, operationDeadline, testHooks);
    if (attempts <= 1) {
      recordFailure('unverifiable');
      return null;
    }
    return retryAcquisition();
  }

  const processStart = ownProcessStartIdentity(remainingProcessProbeMs(processProbeDeadline, operationDeadline, testHooks), testHooks);
  if (!processStart || processStart === 'absent') {
    try { db.close(); } catch {}
    if (attempts <= 1) {
      recordFailure('unverifiable');
      return null;
    }
    return retryAcquisition();
  }

  const owner = {
    version: 1,
    pid: process.pid,
    processStart,
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
  };
  const retry = code => code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED' || code === 'OMC_LOCK_PUBLICATION_RACE' || code === 'OMC_LOCK_RECLAIM_RACE';
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare('SELECT version, pid, process_start, created_at, nonce FROM state_mutation_locks WHERE lock_key = ?').get(key);
    if (row) {
      if (row.version !== 1 || !Number.isSafeInteger(row.pid) || typeof row.process_start !== 'string' || typeof row.created_at !== 'string' || typeof row.nonce !== 'string') {
        db.exec('ROLLBACK');
        db.close();
        recordFailure('unverifiable');
        return null;
      }
      // Issue #4727: Probe the owner outside BEGIN IMMEDIATE to avoid serializing
      // multiple waiters on each other's PowerShell calls (Windows). Release the
      // write lock before probing, then re-acquire it to verify the owner hasn't changed.
      const ownerInfo = { pid: row.pid, processStart: row.process_start, nonce: row.nonce };
      db.exec('ROLLBACK');
      const live = ownerLive(
        { pid: ownerInfo.pid, processStart: ownerInfo.processStart },
        remainingProcessProbeMs(processProbeDeadline, operationDeadline, testHooks),
        testHooks,
      );
      if (live === null) {
        db.close();
        if (attempts <= 1) {
          recordFailure('unverifiable');
          return null;
        }
        return retryAcquisition();
      }
      if (live) {
        db.close();
        recordFailure('contention');
        if (attempts <= 1) {
          return null;
        }
        return retryAcquisition();
      }
      // Owner is dead; reacquire the lock and delete it
      if (!beginWithinDeadline(db, busyTimeoutMs, operationDeadline)) {
        db.close();
        recordFailure('contention');
        return null;
      }
      const recheck = db.prepare('SELECT version, pid, process_start, created_at, nonce FROM state_mutation_locks WHERE lock_key = ?').get(key);
      if (!recheck || recheck.nonce !== ownerInfo.nonce) {
        // Owner changed or was deleted while we were probing; retry
        db.exec('ROLLBACK');
        db.close();
        if (attempts <= 1) {
          recordFailure('contention');
          return null;
        }
        return retryAcquisition();
      }
      db.prepare('DELETE FROM state_mutation_locks WHERE lock_key = ?').run(key);
      // Commit the stale-row removal on its own: the artifact branch below may
      // ROLLBACK to probe outside the write lock, which must not resurrect it.
      db.exec('COMMIT');
      if (!beginWithinDeadline(db, busyTimeoutMs, operationDeadline)) {
        db.close();
        recordFailure('contention');
        return null;
      }
      // Another waiter may have claimed the key between COMMIT and BEGIN, and may
      // even have left a stale row of its own; resolve that row on a fresh attempt.
      if (db.prepare('SELECT 1 FROM state_mutation_locks WHERE lock_key = ?').get(key)) {
        db.exec('ROLLBACK');
        db.close();
        if (attempts <= 1) {
          recordFailure('contention');
          return null;
        }
        return retryAcquisition();
      }
    }

    const artifact = readOwner(lockPath);
    if (artifact !== 'absent') {
      if (!artifact && isFreshEmptyLockArtifact(lockPath, testHooks)) {
        db.exec('ROLLBACK');
        db.close();
        recordFailure('contention');
        return attempts > 1 ? retryAcquisition() : null;
      }
      if (!artifact && lockArtifactGone(lockPath)) {
        // Removed after it was read: the lock is free, so the next attempt takes it.
        db.exec('ROLLBACK');
        db.close();
        return retryAcquisition();
      }
      if (!artifact) {
        db.exec('ROLLBACK');
        db.close();
        recordFailure('unverifiable', invalidLockRefusal(lockPath));
        console.error(`[omc-lock] state_mutation_lock_unverifiable: ${lockPath}`);
        return null;
      }
      // Issue #4727: Same fix as for SQLite row - probe outside BEGIN IMMEDIATE
      const artifactCopy = artifact;
      db.exec('ROLLBACK');
      const live = ownerLive(artifactCopy, remainingProcessProbeMs(processProbeDeadline, operationDeadline, testHooks), testHooks);
      if (live === null) {
        db.close();
        if (attempts <= 1) {
          recordFailure('unverifiable');
          return null;
        }
        return retryAcquisition();
      }
      if (live) {
        db.close();
        recordFailure('contention');
        if (attempts <= 1) {
          return null;
        }
        return retryAcquisition();
      }
      // Owner is dead. Reclaim under the write lock, and only the exact owner
      // file that was probed: another waiter may have reclaimed it and published
      // a live owner while the probe ran without the lock.
      if (!beginWithinDeadline(db, busyTimeoutMs, operationDeadline)) {
        db.close();
        recordFailure('contention');
        return null;
      }
      const claimed = db.prepare('SELECT 1 FROM state_mutation_locks WHERE lock_key = ?').get(key);
      const current = readOwner(lockPath);
      if (claimed || current === 'absent' || JSON.stringify(current) !== JSON.stringify(artifactCopy)) {
        db.exec('ROLLBACK');
        db.close();
        if (attempts <= 1) {
          recordFailure('contention');
          return null;
        }
        return retryAcquisition();
      }
      const identity = ownerArtifactIdentity(lockPath);
      if (!identity) {
        db.exec('ROLLBACK');
        db.close();
        recordFailure('unverifiable');
        return null;
      }
      const reclaimed = reclaimDeadOwner(lockPath, artifactCopy, identity);
      if (reclaimed !== 'removed') {
        db.exec('ROLLBACK');
        db.close();
        if (reclaimed === 'changed' && attempts > 1) {
          return retryAcquisition();
        }
        recordFailure(reclaimed === 'changed' ? 'contention' : 'unverifiable');
        return null;
      }
    }

    db.prepare('INSERT INTO state_mutation_locks (lock_key, version, pid, process_start, created_at, nonce) VALUES (?, 1, ?, ?, ?, ?)').run(key, owner.pid, owner.processStart, owner.createdAt, owner.nonce);
    if (!publishOwner(lockPath, owner)) {
      db.exec('ROLLBACK');
      db.close();
      if (attempts <= 1) {
        recordFailure('contention');
        return null;
      }
      return retryAcquisition();
    }
    db.exec('COMMIT');
    const lock = {
      backend: 'sqlite', db, key, path: lockPath, owner, depth: 1,
      busyTimeoutMs: Number.isFinite(busyTimeoutMs) ? Math.max(0, Math.floor(busyTimeoutMs)) : 2000,
      operationDeadline,
    };
    localLocks.set(key, lock);
    recordFailure(null);
    return lock;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    try { db.close(); } catch {}
    if (isNativeBindingError(error)) sqliteBindingLoadError = nativeBindingDiagnostic(errorMessage(error));
    if (retry(error?.code) && attempts > 1) {
      return retryAcquisition();
    }
    recordFailure(error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED' ? 'contention' : 'unverifiable');
    return null;
  }
}

export function releaseStateFileLockSync(lock, operationDeadline = undefined) {
  if (!lock) return true;
  if (operationDeadline === undefined) operationDeadline = lock.operationDeadline ?? null;
  if (lock.depth > 1) {
    lock.depth -= 1;
    return true;
  }
  if (lock.backend === 'file') {
    localLocks.delete(lock.key);
    try {
      const current = readOwner(lock.path);
      if (current === 'absent') return true;
      if (!current || !sameOwner(current, lock.owner)) {
        recordFailure('unverifiable', `State mutation lock release failed; owner metadata changed or disappeared: ${lock.path}`);
        console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path}`);
        return false;
      }
      unlinkSync(lock.path);
      return true;
    } catch (error) {
      recordFailure('unverifiable', `State mutation lock release failed for ${lock.path}: ${error?.code || 'unknown error'}`);
      console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path} ${error?.code || ''}`.trim());
      return false;
    }
  }

  let retainLockForRetry = false;
  try {
    lock.db.pragma(`busy_timeout = ${boundedBusyTimeoutMs(lock.busyTimeoutMs ?? 2000, operationDeadline)}`);
    lock.db.exec('BEGIN IMMEDIATE');
    const row = lock.db.prepare('SELECT version, pid, process_start, created_at, nonce FROM state_mutation_locks WHERE lock_key = ?').get(lock.key);
    const current = readOwner(lock.path);
    const ownRow = Boolean(row) && row.version === 1 && sameOwner({ pid: row.pid, processStart: row.process_start, nonce: row.nonce }, lock.owner);
    if (!ownRow || !sameOwner(current === 'absent' ? null : current, lock.owner)) {
      // The row is ours even when the owner file was removed or replaced. Drop it,
      // or a later acquisition in this process finds a live row and reports
      // contention until the process exits.
      if (ownRow) lock.db.prepare('DELETE FROM state_mutation_locks WHERE lock_key = ?').run(lock.key);
      lock.db.exec(ownRow ? 'COMMIT' : 'ROLLBACK');
      localLocks.delete(lock.key);
      recordFailure('unverifiable', `State mutation lock release failed; owner metadata changed or disappeared: ${lock.path}`);
      console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path}`);
      return false;
    }
    unlinkSync(lock.path);
    lock.db.prepare('DELETE FROM state_mutation_locks WHERE lock_key = ?').run(lock.key);
    lock.db.exec('COMMIT');
    localLocks.delete(lock.key);
    return true;
  } catch (error) {
    try { lock.db.exec('ROLLBACK'); } catch {}
    if (error?.code === 'SQLITE_BUSY' || error?.code === 'SQLITE_LOCKED') {
      // Keep local ownership so a later same-process acquisition can retry the
      // release instead of leaving a live row that blocks the state path.
      lock.depth = 0;
      localLocks.set(lock.key, lock);
      retainLockForRetry = true;
      recordFailure('contention', `State mutation lock release deferred by contention: ${lock.path}`);
      console.error(`[omc-lock] state_mutation_lock_release_deferred: ${lock.path}`);
      return false;
    }
    localLocks.delete(lock.key);
    recordFailure('unverifiable', `State mutation lock release failed for ${lock.path}: ${error?.code || 'unknown error'}`);
    console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path} ${error?.code || ''}`.trim());
    return false;
  } finally {
    if (!retainLockForRetry) {
      try { lock.db.close(); } catch {}
    }
  }
}

export function withStateFileLockSync(filePath, callback, requireExclusive = false, attempts = 50, busyTimeoutMs = 2000, processProbeTimeoutMs = 3000, overallTimeoutMs = Infinity) {
  return withStateFileLockAtPathSync(`${filePath}.mutation.lock`, callback, requireExclusive, attempts, busyTimeoutMs, processProbeTimeoutMs, overallTimeoutMs);
}

export function withStateFileLockAtPathSync(lockPath, callback, requireExclusive = false, attempts = 50, busyTimeoutMs = 2000, processProbeTimeoutMs = 3000, overallTimeoutMs = Infinity) {
  const lock = acquireStateFileLockAtPathSync(lockPath, attempts, requireExclusive, false, busyTimeoutMs, processProbeTimeoutMs, overallTimeoutMs);
  if (!lock) return { acquired: false, value: undefined };
  let value;
  let releaseFailed = false;
  try {
    value = callback();
  } finally {
    releaseFailed = !releaseStateFileLockSync(lock);
  }
  return releaseFailed
    ? { acquired: false, value: undefined, callbackRan: true }
    : { acquired: true, value };
}

export function acquireRecoveryClaim(path, attempts = 50) {
  const lock = acquireStateFileLockSync(path, attempts, true, true);
  if (!lock) return null;
  const existing = readOwner(path);
  if (existing !== 'absent') {
    if (!existing || ownerLive(existing) !== false) {
      releaseStateFileLockSync(lock);
      return null;
    }
    const identity = ownerArtifactIdentity(path);
    const reclaimed = identity ? reclaimDeadOwner(path, existing, identity) : 'failed';
    if (reclaimed !== 'removed') {
      releaseStateFileLockSync(lock);
      return null;
    }
  }
  const processStart = ownProcessStartIdentity();
  if (!processStart || processStart === 'absent') {
    releaseStateFileLockSync(lock);
    if (attempts <= 1) return null;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    return acquireRecoveryClaim(path, attempts - 1);
  }
  const owner = {
    version: 1,
    pid: process.pid,
    processStart,
    createdAt: new Date().toISOString(),
    nonce: randomUUID(),
  };
  if (!publishOwner(path, owner)) {
    releaseStateFileLockSync(lock);
    return null;
  }
  recoveryLocks.set(path, { lock, owner });
  return owner;
}

export function readRecoveryClaim(path) {
  const owner = readOwner(path);
  return owner === 'absent' ? null : owner;
}

export function releaseRecoveryClaim(path, owner) {
  const held = recoveryLocks.get(path);
  const lock = held?.lock || localLocks.get(canonicalKey(`${path}.mutation.lock`));
  if (!lock) return false;
  let released = true;
  try {
    const current = readRecoveryClaim(path);
    if (sameOwner(current, owner)) {
      try { unlinkSync(path); }
      catch (error) {
        recordFailure('unverifiable', `Recovery claim release failed for ${path}: ${error?.code || 'unknown error'}`);
        console.error(`[omc-lock] recovery_claim_release_failed: ${path} ${error?.code || ''}`.trim());
        released = false;
      }
    }
  } finally {
    recoveryLocks.delete(path);
    if (!releaseStateFileLockSync(lock)) released = false;
  }
  return released;
}

export function sameRecoveryClaim(left, right) {
  return sameOwner(left, right);
}

export function isEmergencyOwnerLive(owner) {
  return ownerLive(owner) !== false;
}
