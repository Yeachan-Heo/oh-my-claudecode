/**
 * Mode State I/O Layer
 *
 * Canonical read/write/clear operations for mode state files.
 * Centralises path resolution, ghost-legacy cleanup, directory creation,
 * and file permissions so that individual mode modules don't duplicate this logic.
 */
import { closeSync, existsSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { createHash, randomUUID } from 'crypto';
import { createRequire } from 'module';
import { getOmcRoot, probeGitTopLevel, resolveSessionStatePaths, ensureSessionStateDir, ensureOmcDir, listSessionIds, validateSessionId, } from './worktree-paths.js';
import { getProcessStartIdentitySync } from '../platform/process-utils.js';
import { atomicWriteJsonSync, sameFileIdentity } from './atomic-write.js';
import { observeModeStateActivation, observeModeStateClear, observeModeStateWrite } from './runs-ledger.js';
/**
 * Derive the .omc root from a state file path itself: state files always
 * live under `<omcRoot>/state/...`, so the last `/state/` boundary is the
 * anchor. Deterministic — unlike getOmcRoot() with no argument, which falls
 * back to process.cwd() and is unreliable inside MCP/server processes.
 */
function omcRootFromStatePath(filePath) {
    const normalized = filePath.replaceAll('\\', '/');
    const idx = normalized.lastIndexOf('/state/');
    if (idx === -1)
        return null;
    return normalized.slice(0, idx);
}
// better-sqlite3 is externalized from plugin bundles and its native install
// script may not have run in a Claude Code plugin cache. Keep loading optional
// so mode state can use the owner-file lock fallback instead of failing import.
const require = createRequire(import.meta.url || (typeof __filename === 'string' ? __filename : process.cwd() + '/'));
const SQLITE_NATIVE_BINDING = 'better_sqlite3.node';
const SQLITE_NATIVE_BINDING_REMEDIATION = 'Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.';
let Database = null;
let sqliteBindingLoadError = null;
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function nativeBindingDiagnostic(detail) {
    const normalizedDetail = detail?.split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim().slice(0, 240);
    const suffix = normalizedDetail ? ` Loader error: ${normalizedDetail}` : '';
    return `better-sqlite3 native binding (${SQLITE_NATIVE_BINDING}) is unavailable. State mutation is using the file-lock fallback. ${SQLITE_NATIVE_BINDING_REMEDIATION}${suffix}`;
}
function isNativeBindingError(error) {
    const message = errorMessage(error);
    return /better[_-]sqlite3(?:\.node)?|bindings(?:\.js)?|MODULE_NOT_FOUND|NODE_MODULE_VERSION|did not self-register|Could not locate the bindings file/i.test(message);
}
try {
    const loaded = require('better-sqlite3');
    const candidate = typeof loaded === 'function'
        ? loaded
        : loaded && typeof loaded === 'object' && 'default' in loaded
            ? loaded.default
            : null;
    if (typeof candidate !== 'function') {
        throw new Error('better-sqlite3 did not export a Database constructor');
    }
    Database = candidate;
}
catch (error) {
    sqliteBindingLoadError = nativeBindingDiagnostic(errorMessage(error));
}
const localLocks = new Map();
let lastMutationLockFailure = null;
let lastMutationLockFailureDetail = null;
// The current process's own start identity is immutable for the process
// lifetime once successfully captured. acquireLockAt spawns a real
// subprocess (ps on Darwin, powershell on Windows) to compute it; caching
// a successful result avoids paying that subprocess cost on every single
// lock acquisition. A transient probe failure (subprocess timeout/spawn
// hiccup under load) is deliberately NOT cached, so the next call retries
// the real probe instead of permanently fail-closing every subsequent
// lock acquisition for the rest of the process lifetime.
let ownProcessStartIdentityCache = null;
function ownProcessStartIdentity() {
    if (ownProcessStartIdentityCache === null) {
        ownProcessStartIdentityCache = getProcessStartIdentitySync(process.pid);
    }
    return ownProcessStartIdentityCache;
}
function sqliteConstructor() {
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
        sqliteBindingLoadError = nativeBindingDiagnostic('simulated native binding load failure');
        return null;
    }
    return Database;
}
/** Explain why SQLite coordination is unavailable, when that is the cause. */
export function getStateMutationLockDiagnostic() {
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
        sqliteBindingLoadError = nativeBindingDiagnostic('simulated native binding load failure');
    }
    return sqliteBindingLoadError;
}
/** Preserve lock-contention errors while making native binding failures actionable. */
export function getStateMutationLockFailureMessage() {
    getStateMutationLockDiagnostic();
    if (lastMutationLockFailureDetail)
        return lastMutationLockFailureDetail;
    if (!sqliteBindingLoadError) {
        return lastMutationLockFailure === 'unverifiable'
            ? 'State mutation lock metadata could not be verified.'
            : 'state mutation lock unavailable';
    }
    if (lastMutationLockFailure === 'contention') {
        return `State mutation lock contention prevented the file-lock fallback. ${sqliteBindingLoadError}`;
    }
    if (lastMutationLockFailure === 'unverifiable') {
        return `${sqliteBindingLoadError} The file-lock fallback metadata could not be verified.`;
    }
    return sqliteBindingLoadError;
}
function mutationDbPath(lockPath) {
    let current = dirname(lockPath);
    while (basename(current) !== 'state') {
        const parent = dirname(current);
        if (parent === current)
            return join(dirname(lockPath), '.state-mutation-locks.db');
        current = parent;
    }
    return join(current, '.state-mutation-locks.db');
}
function ownerFromRow(row) {
    if (!row || row.version !== 1 || !Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.process_start !== 'string' || typeof row.created_at !== 'string' || typeof row.nonce !== 'string')
        return null;
    return { version: 1, pid: row.pid, processStart: row.process_start, createdAt: row.created_at, nonce: row.nonce };
}
function writeAllSync(fd, content, label) {
    const bytes = Buffer.from(content, 'utf8');
    let offset = 0;
    while (offset < bytes.length) {
        const written = writeSync(fd, bytes, offset, bytes.length - offset);
        if (!Number.isInteger(written) || written <= 0)
            throw new Error(`${label} made no progress`);
        offset += written;
    }
    if (fstatSync(fd).size !== bytes.length)
        throw new Error(`${label} size verification failed`);
}
function readLockOwner(path) {
    try {
        const value = JSON.parse(readFileSync(path, 'utf8'));
        const pid = value.pid;
        if (value.version !== 1 || !Number.isSafeInteger(pid) || pid <= 0 || typeof value.processStart !== 'string' || !/^\S+$/.test(value.processStart) || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.nonce !== 'string' || !/^[0-9a-f-]{36}$/i.test(value.nonce))
            return null;
        return value;
    }
    catch (error) {
        return error.code === 'ENOENT' ? 'absent' : null;
    }
}
function sameOwner(left, right) {
    return left !== null && left.pid === right.pid && left.processStart === right.processStart && left.nonce === right.nonce;
}
function lockArtifactIdentity(path) {
    try {
        const stats = statSync(path, { bigint: true });
        return stats.isFile() ? { dev: stats.dev, ino: stats.ino } : null;
    }
    catch {
        return null;
    }
}
/**
 * Remove one exact dead owner publication without ever unlinking a pathname
 * that may have been replaced since it was inspected.  Renaming the observed
 * publication to a unique quarantine path makes the identity check atomic
 * with respect to competing publishers; a replacement owner remains at the
 * final path and is never removed.
 */
function reclaimDeadLockOwner(path, observedOwner, observedIdentity) {
    if (!hardLinksSupported(dirname(path)))
        return 'unsupported';
    const quarantinePath = `${path}.reclaim.${process.pid}.${randomUUID()}`;
    // The liveness verdict can be seconds old (the win32 probe spawns PowerShell),
    // and the identity alone cannot tell a replacement apart when its inode reuses
    // the old one (or when the identity was captured after the probe). Renaming a
    // live replacement into quarantine opens a window in which a third contender
    // publishes, leaving two holders. Re-verify the exact artifact, owner record
    // AND file identity, immediately before the rename. Bracketing the read with
    // two stats binds the record that was read to the identity that was checked.
    const before = lockArtifactIdentity(path);
    const currentOwner = readLockOwner(path);
    const after = lockArtifactIdentity(path);
    if (currentOwner === 'absent' || currentOwner === null || !sameOwner(currentOwner, observedOwner) ||
        before === null || after === null ||
        !sameFileIdentity(before, observedIdentity) || !sameFileIdentity(after, observedIdentity)) {
        return 'changed';
    }
    try {
        renameSync(path, quarantinePath);
    }
    catch (error) {
        return error.code === 'ENOENT' ? 'changed' : 'failed';
    }
    let movedOwner = null;
    let movedIdentity = null;
    try {
        movedOwner = readLockOwner(quarantinePath);
        movedIdentity = lockArtifactIdentity(quarantinePath);
        if (movedOwner !== 'absent' &&
            movedOwner !== null &&
            movedIdentity !== null &&
            sameFileIdentity(movedIdentity, observedIdentity) &&
            sameOwner(movedOwner, observedOwner)) {
            try {
                unlinkSync(quarantinePath);
                return 'removed';
            }
            catch {
                // Restore the exact publication below when cleanup is denied.  A
                // failed reclaim must not leave the final path absent.
            }
        }
    }
    catch {
        // Treat an unreadable or changed quarantine as an unverifiable race.
    }
    // The moved artifact was not the exact dead publication (or its deletion
    // was denied). Restore it only when no replacement has won the final path.
    // If a replacement is already present, leave the quarantine untouched: it
    // may be a live owner and deleting it would violate the lock contract.
    try {
        linkSync(quarantinePath, path);
        try {
            unlinkSync(quarantinePath);
        }
        catch { /* retain the safe hard-link alias */ }
    }
    catch {
        // EEXIST means another owner published while we were restoring; any other
        // failure remains fail-closed and leaves the moved artifact for recovery.
    }
    return 'changed';
}
/** Refusal text for a lock file with no valid owner record that is not a fresh empty publication. */
function invalidLockRefusal(path) {
    return `lock file ${path} has no valid owner record and is not a fresh empty publication. Remove this file by hand to unblock the state write.`;
}
/** Refusal text for a dead owner on a filesystem without hard links, where takeover cannot be made atomic. */
function deadLockRefusal(path) {
    return `lock file ${path} belongs to a process that is no longer running, but this filesystem has no hard links, so the lock cannot be taken over safely. Remove this file by hand to unblock the state write.`;
}
/**
 * True when the directory accepts hard links. Taking over a dead owner renames the
 * observed artifact aside and restores it with linkSync; without links that restore
 * cannot be made atomic, so the takeover is refused on such a filesystem.
 */
function hardLinksSupported(directory) {
    const probe = resolve(directory, `.omc-link-probe.${process.pid}.${randomUUID()}`);
    try {
        closeSync(openSync(probe, 'wx', 0o600));
    }
    catch {
        return false;
    }
    try {
        linkSync(probe, `${probe}.link`);
        return true;
    }
    catch {
        return false;
    }
    finally {
        try {
            unlinkSync(`${probe}.link`);
        }
        catch { /* absent */ }
        try {
            unlinkSync(probe);
        }
        catch { /* absent */ }
    }
}
function ownerLive(owner) {
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(owner.pid))
        return null;
    const current = processStartIdentity(owner.pid);
    if (current === null)
        return null;
    return current === 'absent' ? false : current === owner.processStart;
}
// Errno codes meaning the filesystem has no hard links (DrvFs, exFAT, some shares).
const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL']);
// An empty lock artifact younger than this is still being written by its publisher.
const EMPTY_LOCK_GRACE_MS = 5000;
/**
 * Publish the owner record at `path`, which must not exist. The fully written temp
 * file is hard-linked into place when the filesystem supports links. Where it refuses
 * them, the same bytes are written under an exclusive create on `path`. EEXIST always
 * means another owner holds the lock.
 */
function publishLockArtifact(tempPath, path, content) {
    try {
        linkSync(tempPath, path);
        return;
    }
    catch (error) {
        if (!LINK_UNSUPPORTED_CODES.has(error.code ?? ''))
            throw error;
    }
    const fd = openSync(path, 'wx', 0o600);
    try {
        writeAllSync(fd, content, 'lock owner publication');
        fsyncSync(fd);
    }
    catch (error) {
        try {
            closeSync(fd);
        }
        catch { /* best effort */ }
        try {
            unlinkSync(path);
        }
        catch { /* best effort */ }
        throw error;
    }
    closeSync(fd);
}
/** True for an empty lock artifact created moments ago: its publisher has not written the owner record yet, so it is not abandoned. */
function isFreshEmptyLockArtifact(path) {
    try {
        const stats = statSync(path);
        return stats.isFile() && stats.size === 0 && Date.now() - stats.mtimeMs < EMPTY_LOCK_GRACE_MS;
    }
    catch {
        return false;
    }
}
function publishLockOwner(path, owner) {
    const tempPath = `${path}.${owner.pid}.${owner.nonce}.tmp`;
    let fd;
    try {
        fd = openSync(tempPath, 'wx', 0o600);
        writeAllSync(fd, JSON.stringify(owner), 'lock owner publication');
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        publishLockArtifact(tempPath, path, JSON.stringify(owner));
        try {
            unlinkSync(tempPath);
        }
        catch (error) {
            const code = error.code;
            if (code !== 'EPERM' && code !== 'EBUSY')
                throw error;
        }
        return true;
    }
    catch {
        try {
            if (fd !== undefined)
                closeSync(fd);
        }
        catch { /* best effort */ }
        try {
            unlinkSync(tempPath);
        }
        catch { /* best effort */ }
        return false;
    }
}
function openMutationDb(lockPath) {
    const Database = sqliteConstructor();
    if (!Database)
        return 'unavailable';
    let db = null;
    try {
        const dbPath = mutationDbPath(lockPath);
        for (const sidecar of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
            try {
                const stat = statSync(sidecar);
                if (!stat.isFile() || stat.nlink !== 1) {
                    if (process.env.OMC_LOCK_DEBUG)
                        console.error(`[lock-debug] openMutationDb sidecar-reject ${sidecar} isFile=${stat.isFile()} nlink=${stat.nlink}`);
                    // A refused sidecar is a per-path rejection: retry, never the file-lock fallback.
                    return 'transient';
                }
            }
            catch (error) {
                if (error.code !== 'ENOENT') {
                    if (process.env.OMC_LOCK_DEBUG)
                        console.error(`[lock-debug] openMutationDb sidecar-stat-error ${sidecar} ${error.code}`);
                    return 'transient';
                }
            }
        }
        const injectedBusy = process.env.NODE_ENV === 'test' ? process.env.OMC_TEST_SQLITE_OPEN_BUSY : undefined;
        if (injectedBusy) {
            throw Object.assign(new Error('database is locked'), { code: injectedBusy === '1' ? 'SQLITE_BUSY' : injectedBusy });
        }
        db = new Database(dbPath);
        // Short wait for the open and schema steps only. The 2 s wait is restored for
        // the BEGIN IMMEDIATE transaction below, so one transaction attempt can still
        // wait up to 2 s; the caller retries within its budget.
        db.pragma('busy_timeout = 50');
        db.pragma('journal_mode = WAL');
        db.exec('CREATE TABLE IF NOT EXISTS state_mutation_locks (lock_key TEXT PRIMARY KEY, version INTEGER NOT NULL, pid INTEGER NOT NULL, process_start TEXT NOT NULL, created_at TEXT NOT NULL, nonce TEXT NOT NULL)');
        db.pragma('busy_timeout = 2000');
        return db;
    }
    catch (error) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] openMutationDb open/exec failed for ${lockPath}: ${error?.message}`);
        // A constructor failure is just as unusable as a missing native module;
        // fail over to the owner-file backend rather than silently returning no
        // lock.  Keep the original detail for the remediation message.
        try {
            db?.close();
        }
        catch { /* best effort */ }
        // SQLITE_BUSY/SQLITE_LOCKED is contention from a concurrent owner, not a
        // missing backend: retry without recording a process-wide failure.
        const code = error?.code;
        if (isSqliteContention(code))
            return 'busy';
        const detail = isNativeBindingError(error)
            ? errorMessage(error)
            : `SQLite backend initialization failed: ${errorMessage(error)}`;
        sqliteBindingLoadError = nativeBindingDiagnostic(detail);
        return 'unavailable';
    }
}
// SQLITE_BUSY and SQLITE_LOCKED, and their extended codes (SQLITE_BUSY_RECOVERY, SQLITE_LOCKED_SHAREDCACHE, ...), are contention from a concurrent owner.
function isSqliteContention(code) {
    return code?.startsWith('SQLITE_BUSY') === true || code?.startsWith('SQLITE_LOCKED') === true;
}
function acquireFileLockAt(path, attempts) {
    // The owner publication is shared with the SQLite backend.  A fallback
    // contender therefore still excludes a SQLite contender, and vice versa;
    // the database is only an additional metadata/serialization layer.
    lastMutationLockFailureDetail = null;
    const key = (() => {
        try {
            return resolve(realpathSync(dirname(path)), basename(path));
        }
        catch {
            return resolve(path);
        }
    })();
    const processStart = ownProcessStartIdentity();
    if (!processStart || processStart === 'absent') {
        lastMutationLockFailure = 'unverifiable';
        return null;
    }
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        const owner = {
            version: 1,
            pid: process.pid,
            processStart,
            createdAt: new Date().toISOString(),
            nonce: randomUUID(),
        };
        const tempPath = `${path}.${owner.pid}.${owner.nonce}.tmp`;
        let fd;
        try {
            fd = openSync(tempPath, 'wx', 0o600);
            writeAllSync(fd, JSON.stringify(owner), 'lock owner publication');
            fsyncSync(fd);
            closeSync(fd);
            fd = undefined;
            publishLockArtifact(tempPath, path, JSON.stringify(owner));
            try {
                unlinkSync(tempPath);
            }
            catch (error) {
                const code = error.code;
                if (code !== 'EPERM' && code !== 'EBUSY')
                    throw error;
            }
            const lock = { backend: 'file', key, path, owner, depth: 1 };
            localLocks.set(key, lock);
            lastMutationLockFailure = null;
            lastMutationLockFailureDetail = null;
            return lock;
        }
        catch (error) {
            try {
                if (fd !== undefined)
                    closeSync(fd);
            }
            catch { /* best effort */ }
            try {
                unlinkSync(tempPath);
            }
            catch { /* best effort */ }
            const code = error?.code;
            if (code !== 'EEXIST') {
                lastMutationLockFailure = 'unverifiable';
                return null;
            }
            // Capture the file identity before the probe. If it changes during the probe,
            // another process has published a replacement lock and we must skip reclamation.
            const observedIdentity = lockArtifactIdentity(path);
            if (observedIdentity === null)
                continue;
            const existing = readLockOwner(path);
            if (existing === 'absent')
                continue;
            if (!existing && isFreshEmptyLockArtifact(path)) {
                lastMutationLockFailure = 'contention';
                if (attempt + 1 < attempts) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    continue;
                }
                return null;
            }
            if (!existing) {
                // No owner record and not fresh: the publisher died before writing it.
                // Never reclaim automatically; a second owner could appear in the gap.
                lastMutationLockFailure = 'unverifiable';
                lastMutationLockFailureDetail = invalidLockRefusal(path);
                return null;
            }
            // Re-verify the identity hasn't changed before probing liveness.
            const recheck = lockArtifactIdentity(path);
            if (!recheck || !sameFileIdentity(recheck, observedIdentity))
                continue;
            const live = ownerLive(existing);
            if (live === null) {
                lastMutationLockFailure = 'unverifiable';
                return null;
            }
            if (live) {
                lastMutationLockFailure = 'contention';
                if (attempt + 1 < attempts) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    continue;
                }
                return null;
            }
            const reclaimed = reclaimDeadLockOwner(path, existing, observedIdentity);
            if (reclaimed === 'failed' || reclaimed === 'unsupported') {
                lastMutationLockFailure = 'unverifiable';
                if (reclaimed === 'unsupported')
                    lastMutationLockFailureDetail = deadLockRefusal(path);
                return null;
            }
        }
    }
    lastMutationLockFailure = 'contention';
    return null;
}
function acquireLockAt(path, attempts = 50) {
    lastMutationLockFailureDetail = null;
    mkdirSync(dirname(path), { recursive: true });
    const key = (() => { try {
        return resolve(realpathSync(dirname(path)), basename(path));
    }
    catch {
        return resolve(path);
    } })();
    const held = localLocks.get(key);
    if (held) {
        held.depth += 1;
        return held;
    }
    const db = openMutationDb(path);
    if (db === 'unavailable')
        return acquireFileLockAt(path, attempts);
    if (db === 'transient' || db === 'busy') {
        // Transient: sidecar validation can observe a mid-write WAL/SHM state
        // from a concurrent owner. Busy: another owner holds the database. Both
        // retry with the same backoff as contention. Only exhausted busy is
        // reported as contention; exhausted sidecar validation stays unverifiable.
        if (attempts <= 1) {
            lastMutationLockFailure = db === 'busy' ? 'contention' : 'unverifiable';
            return null;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return acquireLockAt(path, attempts - 1);
    }
    const processStart = ownProcessStartIdentity();
    if (!processStart) {
        try {
            db.close();
        }
        catch { /* best effort */ }
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] acquireLockAt processStart-null ${path}`);
        // Transient: the identity probe (spawnSync ps/powershell) can time out
        // under CI/system load without the process itself being unavailable.
        // Retry within budget instead of failing closed on the first probe miss.
        if (attempts <= 1) {
            lastMutationLockFailure = 'unverifiable';
            return null;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return acquireLockAt(path, attempts - 1);
    }
    const owner = { version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() };
    try {
        db.exec('BEGIN IMMEDIATE');
        const rawRow = db.prepare('SELECT version, pid, process_start, created_at, nonce FROM state_mutation_locks WHERE lock_key = ?').get(key);
        if (rawRow) {
            const row = ownerFromRow(rawRow);
            if (!row) {
                db.exec('ROLLBACK');
                db.close();
                lastMutationLockFailure = 'unverifiable';
                if (process.env.OMC_LOCK_DEBUG)
                    console.error(`[lock-debug] acquireLockAt row-invalid ${path}`);
                return null;
            }
            const live = ownerLive(row);
            if (live === null || live) {
                db.exec('ROLLBACK');
                db.close();
                if (process.env.OMC_LOCK_DEBUG)
                    console.error(`[lock-debug] acquireLockAt row-live=${live} ${path}`);
                if (live === null || attempts <= 1) {
                    lastMutationLockFailure = live === null ? 'unverifiable' : 'contention';
                    return null;
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                return acquireLockAt(path, attempts - 1);
            }
            db.prepare('DELETE FROM state_mutation_locks WHERE lock_key = ?').run(key);
        }
        const artifact = readLockOwner(path);
        if (artifact !== 'absent') {
            if (!artifact && isFreshEmptyLockArtifact(path)) {
                db.exec('ROLLBACK');
                db.close();
                if (attempts > 1) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    return acquireLockAt(path, attempts - 1);
                }
                lastMutationLockFailure = 'contention';
                return null;
            }
            if (!artifact) {
                db.exec('ROLLBACK');
                db.close();
                lastMutationLockFailure = 'unverifiable';
                lastMutationLockFailureDetail = invalidLockRefusal(path);
                console.error(`[omc-lock] state_mutation_lock_unverifiable: ${path}`);
                return null;
            }
            // Capture the identity before the liveness probe, as acquireFileLockAt does.
            // A vanished artifact is a race to retry, not an unverifiable lock.
            const observedIdentity = lockArtifactIdentity(path);
            if (observedIdentity === null) {
                db.exec('ROLLBACK');
                db.close();
                if (attempts > 1) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    return acquireLockAt(path, attempts - 1);
                }
                lastMutationLockFailure = 'unverifiable';
                return null;
            }
            const live = ownerLive(artifact);
            if (live === null || live) {
                db.exec('ROLLBACK');
                db.close();
                if (process.env.OMC_LOCK_DEBUG)
                    console.error(`[lock-debug] acquireLockAt artifact-live=${live} ${path}`);
                if (live === null || attempts <= 1) {
                    lastMutationLockFailure = live === null ? 'unverifiable' : 'contention';
                    return null;
                }
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                return acquireLockAt(path, attempts - 1);
            }
            const reclaimed = reclaimDeadLockOwner(path, artifact, observedIdentity);
            if (reclaimed !== 'removed') {
                db.exec('ROLLBACK');
                db.close();
                if (reclaimed === 'changed' && attempts > 1) {
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                    return acquireLockAt(path, attempts - 1);
                }
                lastMutationLockFailure = reclaimed === 'changed' ? 'contention' : 'unverifiable';
                if (reclaimed === 'unsupported')
                    lastMutationLockFailureDetail = deadLockRefusal(path);
                return null;
            }
        }
        db.prepare('INSERT INTO state_mutation_locks (lock_key, version, pid, process_start, created_at, nonce) VALUES (?, 1, ?, ?, ?, ?)').run(key, owner.pid, owner.processStart, owner.createdAt, owner.nonce);
        if (!publishLockOwner(path, owner)) {
            db.exec('ROLLBACK');
            db.close();
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] acquireLockAt publish-failed ${path}`);
            // The lock artifact may have been (re)written by a concurrent owner
            // between our absent/dead check and this publish (e.g. linkSync sees
            // EEXIST). This is contention, not corruption; retry within budget
            // instead of failing closed on the first race.
            if (attempts <= 1) {
                lastMutationLockFailure = 'contention';
                return null;
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            return acquireLockAt(path, attempts - 1);
        }
        db.exec('COMMIT');
        const lock = { backend: 'sqlite', db, key, path, owner, depth: 1 };
        localLocks.set(key, lock);
        lastMutationLockFailure = null;
        lastMutationLockFailureDetail = null;
        return lock;
    }
    catch (error) {
        try {
            db.exec('ROLLBACK');
        }
        catch { /* best effort */ }
        try {
            db.close();
        }
        catch { /* best effort */ }
        // SQLITE_BUSY/SQLITE_LOCKED are transient contention from a concurrent
        // owner mid-transaction, not an integrity failure; retry within budget
        // the same way row/artifact contention does. Any other error still
        // fails closed immediately.
        const code = error?.code;
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] acquireLockAt caught-error ${path} code=${code} msg=${error?.message}`);
        if (isSqliteContention(code) && attempts > 1) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            return acquireLockAt(path, attempts - 1);
        }
        lastMutationLockFailure = isSqliteContention(code)
            ? 'contention'
            : 'unverifiable';
        return null;
    }
}
function acquireMutationLock(filePath) {
    return acquireLockAt(`${filePath}.mutation.lock`);
}
function releaseMutationLock(lock) {
    if (!lock)
        return true;
    if (lock.depth > 1) {
        lock.depth -= 1;
        return true;
    }
    localLocks.delete(lock.key);
    if (lock.backend === 'file') {
        try {
            const artifact = readLockOwner(lock.path);
            if (artifact === 'absent') {
                // Kept as on dev: a lock artifact that vanished before release is not a failure.
                // The diagnostic makes the case visible, since exclusion may have been lost.
                console.error(`[omc-lock] state_mutation_lock_absent_on_release: ${lock.path}`);
                return true;
            }
            if (!artifact || !sameOwner(artifact, lock.owner)) {
                lastMutationLockFailure = 'unverifiable';
                lastMutationLockFailureDetail = `State mutation lock release failed; owner metadata changed or disappeared: ${lock.path}`;
                console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path}`);
                return false;
            }
            unlinkSync(lock.path);
            return true;
        }
        catch (error) {
            lastMutationLockFailure = 'unverifiable';
            lastMutationLockFailureDetail = `State mutation lock release failed for ${lock.path}: ${error.code ?? 'unknown error'}`;
            console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path} ${error.code ?? ''}`.trim());
            return false;
        }
    }
    try {
        lock.db.exec('BEGIN IMMEDIATE');
        const row = ownerFromRow(lock.db.prepare('SELECT version, pid, process_start, created_at, nonce FROM state_mutation_locks WHERE lock_key = ?').get(lock.key));
        const artifact = readLockOwner(lock.path);
        if (!sameOwner(row, lock.owner) || !sameOwner(artifact === 'absent' ? null : artifact, lock.owner)) {
            lock.db.exec('ROLLBACK');
            lastMutationLockFailure = 'unverifiable';
            lastMutationLockFailureDetail = `State mutation lock release failed; owner metadata changed or disappeared: ${lock.path}`;
            console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path}`);
            return false;
        }
        unlinkSync(lock.path);
        lock.db.prepare('DELETE FROM state_mutation_locks WHERE lock_key = ?').run(lock.key);
        lock.db.exec('COMMIT');
        return true;
    }
    catch (error) {
        try {
            lock.db.exec('ROLLBACK');
        }
        catch { /* best effort */ }
        lastMutationLockFailure = 'unverifiable';
        lastMutationLockFailureDetail = `State mutation lock release failed for ${lock.path}: ${error.code ?? 'unknown error'}`;
        console.error(`[omc-lock] state_mutation_lock_release_failed: ${lock.path} ${error.code ?? ''}`.trim());
        return false;
    }
    finally {
        try {
            lock.db.close();
        }
        catch { /* best effort */ }
    }
}
/** Executes a read or mutation against a state file under its mutation lock. */
export function withStateFileMutationLock(filePath, callback, requireExclusive = false) {
    void requireExclusive;
    const lock = acquireLockAt(`${filePath}.mutation.lock`);
    if (!lock)
        return { acquired: false, value: undefined };
    let value;
    let releaseFailed = false;
    try {
        value = callback();
    }
    finally {
        releaseFailed = !releaseMutationLock(lock);
    }
    return releaseFailed ? { acquired: false, value: undefined } : { acquired: true, value };
}
function processStartIdentity(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0)
        return null;
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_EMERGENCY_PROCESS_START_UNKNOWN_PID === String(pid))
        return null;
    const identity = getProcessStartIdentitySync(pid);
    if (identity !== null)
        return identity;
    try {
        process.kill(pid, 0);
        return null;
    }
    catch (error) {
        const code = error.code;
        return code === 'ESRCH' ? 'absent' : null;
    }
}
export function observeStateFileActivation(filePath, previous, next) {
    const omcRoot = omcRootFromStatePath(filePath);
    if (omcRoot)
        observeModeStateActivation(omcRoot, filePath, previous, next);
}
export function writeStateFileLocked(filePath, state) {
    if (!recoverEmergencyStateFile(filePath))
        return false;
    const lock = acquireMutationLock(filePath);
    if (!lock)
        return false;
    let success = false;
    try {
        atomicWriteJsonSync(filePath, state);
        success = true;
    }
    catch {
        success = false;
    }
    if (success) {
        const omcRoot = omcRootFromStatePath(filePath);
        if (omcRoot)
            observeModeStateWrite(omcRoot, filePath, state);
    }
    return releaseMutationLock(lock) && success;
}
export function clearStateFileLocked(filePath, expectedGeneration) {
    if (!recoverEmergencyStateFile(filePath))
        return false;
    const lock = acquireMutationLock(filePath);
    if (!lock)
        return false;
    let previousState = null;
    try {
        if (existsSync(filePath))
            previousState = JSON.parse(readFileSync(filePath, 'utf8'));
    }
    catch {
        previousState = null;
    }
    let success = false;
    try {
        if (existsSync(filePath)) {
            if (!expectedGeneration || sameStateFileGeneration(filePath, expectedGeneration)) {
                if (expectedGeneration) {
                    replaceGenerationForTest(filePath);
                }
                if (!expectedGeneration || sameStateFileGeneration(filePath, expectedGeneration)) {
                    unlinkSync(filePath);
                    success = true;
                }
            }
            else {
                success = false;
            }
        }
        else {
            success = true;
        }
    }
    catch {
        success = false;
    }
    if (success) {
        const omcRoot = omcRootFromStatePath(filePath);
        if (omcRoot)
            observeModeStateClear(omcRoot, filePath, previousState);
    }
    return releaseMutationLock(lock) && success;
}
export function clearStateFileLockedIf(filePath, predicate, recoveryOptions, expectedGeneration) {
    if (!recoverEmergencyStateFile(filePath, recoveryOptions))
        return 'failed';
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_PATH === filePath && process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_BASE64) {
        try {
            const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_BASE64, 'base64').toString('utf8'));
            atomicWriteJsonSync(filePath, replacement);
        }
        finally {
            delete process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_PATH;
            delete process.env.OMC_TEST_CONDITIONAL_CLEAR_REPLACEMENT_BASE64;
        }
    }
    const lock = acquireMutationLock(filePath);
    if (!lock)
        return 'failed';
    let result = null;
    try {
        if (!existsSync(filePath)) {
            result = 'skipped';
        }
        else if (expectedGeneration && !sameStateFileGeneration(filePath, expectedGeneration)) {
            result = 'skipped';
        }
        else {
            let current;
            try {
                current = JSON.parse(readFileSync(filePath, 'utf8'));
            }
            catch {
                current = undefined;
            }
            if (!current || !predicate(current)) {
                result = current ? 'skipped' : 'failed';
            }
            else {
                if (expectedGeneration) {
                    replaceGenerationForTest(filePath);
                    if (!sameStateFileGeneration(filePath, expectedGeneration)) {
                        result = 'skipped';
                    }
                }
                if (result !== null) {
                    // JSON parsing or generation validation already determined the
                    // result; do not unlink a different publication.
                }
                else {
                    unlinkSync(filePath);
                    result = 'cleared';
                    const omcRoot = omcRootFromStatePath(filePath);
                    if (omcRoot)
                        observeModeStateClear(omcRoot, filePath, current);
                }
            }
        }
    }
    catch {
        result = 'failed';
    }
    return releaseMutationLock(lock) ? result ?? 'failed' : 'failed';
}
export function writeStateFileLockedIf(filePath, predicate, transform) {
    if (!recoverEmergencyStateFile(filePath))
        return 'failed';
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_CONDITIONAL_WRITE_REPLACEMENT_PATH === filePath && process.env.OMC_TEST_CONDITIONAL_WRITE_REPLACEMENT_BASE64) {
        try {
            const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_CONDITIONAL_WRITE_REPLACEMENT_BASE64, 'base64').toString('utf8'));
            atomicWriteJsonSync(filePath, replacement);
        }
        finally {
            delete process.env.OMC_TEST_CONDITIONAL_WRITE_REPLACEMENT_PATH;
            delete process.env.OMC_TEST_CONDITIONAL_WRITE_REPLACEMENT_BASE64;
        }
    }
    if (!existsSync(filePath))
        return 'skipped';
    const lock = acquireMutationLock(filePath);
    if (!lock)
        return 'failed';
    let result = 'failed';
    try {
        if (!existsSync(filePath)) {
            result = 'skipped';
        }
        else {
            let current;
            try {
                current = JSON.parse(readFileSync(filePath, 'utf8'));
            }
            catch {
                current = undefined;
            }
            if (!current) {
                result = 'failed';
            }
            else if (!predicate(current)) {
                result = 'skipped';
            }
            else {
                const next = transform(current);
                atomicWriteJsonSync(filePath, next);
                result = 'written';
                observeStateFileActivation(filePath, current, next);
            }
        }
    }
    catch {
        result = 'failed';
    }
    return releaseMutationLock(lock) ? result : 'failed';
}
export function writeStateFileLockedCreateIf(filePath, predicate, transform) {
    if (!recoverEmergencyStateFile(filePath)) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] CreateIf recoverEmergency failed ${filePath}`);
        return 'failed';
    }
    const lock = acquireMutationLock(filePath);
    if (!lock) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] CreateIf acquireMutationLock failed ${filePath}`);
        return 'failed';
    }
    let result = 'failed';
    try {
        if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_CONDITIONAL_CREATE_REPLACEMENT_PATH === filePath && process.env.OMC_TEST_CONDITIONAL_CREATE_REPLACEMENT_BASE64) {
            try {
                const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_CONDITIONAL_CREATE_REPLACEMENT_BASE64, 'base64').toString('utf8'));
                atomicWriteJsonSync(filePath, replacement);
            }
            finally {
                delete process.env.OMC_TEST_CONDITIONAL_CREATE_REPLACEMENT_PATH;
                delete process.env.OMC_TEST_CONDITIONAL_CREATE_REPLACEMENT_BASE64;
            }
        }
        let current = null;
        let parseFailed = false;
        if (existsSync(filePath)) {
            try {
                current = JSON.parse(readFileSync(filePath, 'utf8'));
            }
            catch (error) {
                if (process.env.OMC_LOCK_DEBUG)
                    console.error(`[lock-debug] CreateIf JSON-parse-failed ${filePath} ${error?.message}`);
                parseFailed = true;
            }
        }
        if (parseFailed) {
            result = 'failed';
        }
        else if (!predicate(current)) {
            result = 'skipped';
        }
        else {
            const next = transform(current);
            atomicWriteJsonSync(filePath, next);
            result = 'written';
            observeStateFileActivation(filePath, current, next);
        }
    }
    catch (error) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] CreateIf caught-error ${filePath} ${error?.message}`);
        result = 'failed';
    }
    return releaseMutationLock(lock) ? result : 'failed';
}
function stateDigest(raw) {
    return createHash('sha256').update(raw).digest('hex');
}
function emergencyJournalPath(filePath) {
    return `${filePath}.emergency-journal.json`;
}
function sessionOwnerFromStatePath(filePath) {
    const match = filePath.replaceAll('\\', '/').match(/\/state\/sessions\/([^/]+)(?:\/|$)/);
    return match?.[1];
}
function emergencyOwner() {
    const processStart = ownProcessStartIdentity();
    return processStart !== null ? { pid: process.pid, processStart, nonce: randomUUID() } : null;
}
function sameEmergencyOwner(left, right) {
    return left.pid === right.pid && left.processStart === right.processStart && left.nonce === right.nonce;
}
/** Unknown process identity is treated as live: stealing a claim is never safe. */
function isEmergencyOwnerLive(owner) {
    const current = processStartIdentity(owner.pid);
    return current === null || (current !== 'absent' && current === owner.processStart);
}
function journalIsOwned(path, transactionId, owner) {
    const current = readEmergencyJournal(path);
    return current !== null && current.transactionId === transactionId && sameEmergencyOwner(current.owner, owner);
}
function writeEmergencyJournal(path, journal, requireOwnership = true) {
    try {
        if (requireOwnership && !journalIsOwned(path, journal.transactionId, journal.owner))
            return false;
        atomicWriteJsonSync(path, journal);
        return !requireOwnership || journalIsOwned(path, journal.transactionId, journal.owner);
    }
    catch {
        return false;
    }
}
// Windows processStart is formatted as `ticks:<n>` (see
// getProcessStartIdentitySync); the literal colon is illegal in NTFS
// filenames and made every linkSync() in publishEmergencyFileExclusive fail
// with EINVAL. Filename-embedded process-start identities are sanitized
// through these two functions (encode when building a temp name, decode
// when parsing one back out of a directory listing) so the pid-reuse
// staleness check in reconcileEmergencyPublicationTemps keeps working
// unchanged cross-platform.
function encodeProcessStartForFilename(processStart) {
    return processStart.replace(/:/g, '_c_');
}
function decodeProcessStartFromFilename(encoded) {
    return encoded.replace(/_c_/g, ':');
}
function emergencyPublicationTempPath(path) {
    const processStart = ownProcessStartIdentity();
    if (!processStart)
        return null;
    return `${path}.${process.pid}.${encodeProcessStartForFilename(processStart)}.${randomUUID()}.tmp`;
}
/** Publishes a complete, durable transaction file without exposing a partial final path. */
function publishEmergencyFileExclusive(path, content) {
    const tempPath = emergencyPublicationTempPath(path);
    let fd;
    try {
        if (!tempPath)
            return false;
        mkdirSync(dirname(path), { recursive: true });
        fd = openSync(tempPath, 'wx', 0o600);
        const bytes = Buffer.from(content);
        let offset = 0;
        while (offset < bytes.length) {
            const written = writeSync(fd, bytes, offset, bytes.length - offset);
            if (written <= 0)
                throw new Error('emergency publication made no progress');
            offset += written;
        }
        fsyncSync(fd);
        if (statSync(tempPath).size !== bytes.length)
            throw new Error('emergency publication truncated');
        closeSync(fd);
        fd = undefined;
        publishLockArtifact(tempPath, path, content);
        try {
            unlinkSync(tempPath);
        }
        catch (error) {
            // The target link is already published; the finally block retries the temp cleanup.
            const code = error.code;
            if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOENT')
                throw error;
        }
        return true;
    }
    catch (error) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] publishEmergencyFileExclusive failed path=${path} tempPath=${tempPath} pathExists=${existsSync(path)} err=${error?.code} ${error?.message}`);
        return false;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* best-effort descriptor cleanup */ }
        }
        if (tempPath) {
            const generation = fileIdentity(tempPath);
            try {
                if (generation && sameFile(tempPath, generation))
                    unlinkSync(tempPath);
            }
            catch { /* best-effort unpublished temp cleanup */ }
        }
    }
}
function acquireRecoveryClaim(path, attempts = 50) {
    const processStart = ownProcessStartIdentity();
    if (!processStart) {
        // Transient: the identity probe can fail under the same load that
        // causes SQLite lock contention. Retry within budget rather than
        // failing closed on the first transient probe failure.
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] acquireRecoveryClaim processStart-null ${path}`);
        if (attempts <= 1)
            return null;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return acquireRecoveryClaim(path, attempts - 1);
    }
    const lock = acquireLockAt(`${path}.recovery.guard`, attempts);
    if (!lock) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] acquireRecoveryClaim guard-lock-null ${path}`);
        return null;
    }
    const existing = readRecoveryClaim(path);
    if (existing) {
        const live = ownerLive(existing);
        if (live === null || live) {
            releaseMutationLock(lock);
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] acquireRecoveryClaim existing-live=${live} ${path}`);
            return null;
        }
        try {
            unlinkSync(path);
        }
        catch (error) {
            releaseMutationLock(lock);
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] acquireRecoveryClaim existing-unlink-failed ${path} ${error.code}`);
            return null;
        }
    }
    const owner = { version: 1, pid: process.pid, processStart, createdAt: new Date().toISOString(), nonce: randomUUID() };
    if (!publishEmergencyFileExclusive(path, JSON.stringify(owner))) {
        releaseMutationLock(lock);
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] acquireRecoveryClaim publish-failed ${path}`);
        return null;
    }
    return owner;
}
function readRecoveryClaim(path) {
    try {
        const owner = JSON.parse(readFileSync(path, 'utf8'));
        return owner.version === 1 && Number.isSafeInteger(owner.pid) && owner.pid > 0 && typeof owner.processStart === 'string' && typeof owner.createdAt === 'string' && typeof owner.nonce === 'string' ? owner : null;
    }
    catch {
        return null;
    }
}
function sameRecoveryClaim(left, right) {
    return left.pid === right.pid && left.processStart === right.processStart && left.nonce === right.nonce;
}
function releaseRecoveryClaim(path, owner) {
    const guardPath = `${path}.recovery.guard`;
    const key = (() => { try {
        return resolve(realpathSync(dirname(guardPath)), basename(guardPath));
    }
    catch {
        return resolve(guardPath);
    } })();
    const lock = localLocks.get(key);
    if (!lock)
        return;
    try {
        const current = readRecoveryClaim(path);
        if (current && sameRecoveryClaim(current, owner)) {
            // A failed unlink here (Windows: transient EBUSY/EPERM from a
            // lingering handle or AV scan) leaves the claim artifact on disk
            // permanently, poisoning every future recoverEmergencyStateFile call
            // for this path as "unattributable" (fail-closed). Retry within a
            // short budget before giving up, matching the retry discipline used
            // for lock/identity-probe contention elsewhere in this file.
            for (let attempt = 0; attempt < 10; attempt += 1) {
                try {
                    unlinkSync(path);
                    break;
                }
                catch (error) {
                    if (error.code === 'ENOENT')
                        break;
                    if (attempt === 9) {
                        if (process.env.OMC_LOCK_DEBUG)
                            console.error(`[lock-debug] releaseRecoveryClaim unlink-failed-after-retries ${path} ${error.code}`);
                        break;
                    }
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
                }
            }
        }
    }
    catch { /* best-effort exact-owner release */ }
    releaseMutationLock(lock);
}
/** Claims a transaction journal without replacing a concurrent transaction. */
function createEmergencyJournal(path, journal) {
    return publishEmergencyFileExclusive(path, JSON.stringify(journal));
}
function readEmergencyJournal(path) {
    try {
        const journal = JSON.parse(readFileSync(path, 'utf8'));
        if (journal.version !== 1 || typeof journal.transactionId !== 'string' || !/^[0-9a-f-]{36}$/i.test(journal.transactionId) ||
            !journal.owner || !Number.isInteger(journal.owner.pid) || journal.owner.pid <= 0 || typeof journal.owner.processStart !== 'string' ||
            typeof journal.owner.nonce !== 'string' || !/^[0-9a-f-]{36}$/i.test(journal.owner.nonce) ||
            (journal.sessionOwner !== undefined && typeof journal.sessionOwner !== 'string') ||
            (journal.originalDigest !== undefined && (typeof journal.originalDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(journal.originalDigest))) ||
            (journal.intendedDigest !== undefined && (typeof journal.intendedDigest !== 'string' || !/^[0-9a-f]{64}$/i.test(journal.intendedDigest))) ||
            (journal.intent !== undefined && journal.intent !== 'clear' && journal.intent !== 'publish') ||
            typeof journal.quarantinePath !== 'string' ||
            (journal.phase !== 'preparing' && journal.phase !== 'prepared' && journal.phase !== 'quarantined' && journal.phase !== 'published'))
            return null;
        const complete = typeof journal.originalDigest === 'string' && (journal.intent === 'clear' || (journal.intent === 'publish' && typeof journal.intendedDigest === 'string'));
        return journal.phase === 'preparing' || complete ? journal : null;
    }
    catch {
        return null;
    }
}
function fileIdentity(path) {
    try {
        const stat = statSync(path, { bigint: true });
        return { dev: stat.dev, ino: stat.ino };
    }
    catch {
        return null;
    }
}
// sameFileIdentity is imported from atomic-write.js and handles Windows dev=0 quirk
// Do not redefine it locally
function captureStateFile(path) {
    try {
        const before = fileIdentity(path);
        if (!before)
            return null;
        const raw = readFileSync(path, 'utf8');
        const after = fileIdentity(path);
        if (!after || !sameFileIdentity(before, after))
            return null;
        const confirm = readFileSync(path, 'utf8');
        if (confirm !== raw || !sameFile(path, before))
            return null;
        return {
            path,
            generation: { ...before, digest: stateDigest(raw) },
            raw,
        };
    }
    catch {
        return null;
    }
}
/** Capture one exact publication for callers whose state file is not a mode file. */
export function captureStateFileGeneration(path) {
    return captureStateFile(path);
}
function sameStateFileGeneration(path, expected) {
    try {
        const identity = fileIdentity(path);
        if (!identity || !sameFileIdentity(identity, expected))
            return false;
        return stateDigest(readFileSync(path, 'utf8')) === expected.digest;
    }
    catch {
        return false;
    }
}
/** Deterministic test-only publication at the final generation-clear boundary. */
function replaceGenerationForTest(path) {
    if (process.env.NODE_ENV !== 'test' ||
        process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_PATH !== path ||
        !process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_BASE64)
        return;
    try {
        const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_BASE64, 'base64').toString('utf8'));
        atomicWriteJsonSync(path, replacement);
    }
    finally {
        delete process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_PATH;
        delete process.env.OMC_TEST_GENERATION_CLEAR_REPLACEMENT_BASE64;
    }
}
function sameFile(path, expected) {
    const actual = fileIdentity(path);
    return actual !== null && sameFileIdentity(actual, expected);
}
function reconcileEmergencyPublicationTemps(filePath, authorizeState) {
    const directory = dirname(filePath);
    const base = basename(filePath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^${base}\\.emergency-(journal\\.json|recovery\\.claim|quarantine\\.[0-9a-f-]{36}\\.payload)\\.(\\d+)\\.([^.]+)\\.([0-9a-f-]{36})\\.tmp$`, 'i');
    let names;
    try {
        names = readdirSync(directory);
    }
    catch (error) {
        return error.code === 'ENOENT';
    }
    for (const name of names) {
        const match = pattern.exec(name);
        if (!match)
            continue;
        const path = join(directory, name);
        const matchedProcessStart = decodeProcessStartFromFilename(match[3]);
        const currentStart = processStartIdentity(Number(match[2]));
        if (currentStart === null || currentStart === matchedProcessStart)
            return false;
        const generation = fileIdentity(path);
        try {
            if (!generation)
                return false;
            const raw = readFileSync(path, 'utf8');
            if (authorizeState) {
                if (match[1] === 'journal.json') {
                    const journal = readEmergencyJournal(path);
                    if (!journal || !recoveryGenerationsAuthorized(filePath, journal, authorizeState))
                        return false;
                }
                else if (match[1].startsWith('quarantine.')) {
                    const state = JSON.parse(raw);
                    if (!state || typeof state !== 'object' || Array.isArray(state) || !authorizeState(state))
                        return false;
                }
                else {
                    const claim = readRecoveryClaim(path);
                    if (!claim || claim.pid !== Number(match[2]) || claim.processStart !== matchedProcessStart || claim.nonce !== match[4])
                        return false;
                }
            }
            if (!sameFile(path, generation) || stateDigest(readFileSync(path, 'utf8')) !== stateDigest(raw))
                return false;
            unlinkSync(path);
        }
        catch {
            return false;
        }
    }
    return true;
}
/** Captures only the authenticated source generation and never unlinks a replacement. */
function captureAndUnlinkPrimary(filePath, quarantinePath, expectedDigest) {
    try {
        linkSync(filePath, quarantinePath);
        const captured = fileIdentity(quarantinePath);
        if (!captured || stateDigest(readFileSync(quarantinePath, 'utf8')) !== expectedDigest || !sameFile(filePath, captured))
            return false;
        emergencyReplaceAtCaptureBoundary(filePath);
        if (!sameFile(filePath, captured) || stateDigest(readFileSync(filePath, 'utf8')) !== expectedDigest)
            return false;
        unlinkSync(filePath);
        return true;
    }
    catch {
        return false;
    }
}
function removeOwnedEmergencyArtifacts(journalPath, journal, removeQuarantine) {
    try {
        if (!journalIsOwned(journalPath, journal.transactionId, journal.owner))
            return false;
        if (removeQuarantine) {
            try {
                unlinkSync(journal.quarantinePath);
            }
            catch { /* absent */ }
        }
        try {
            unlinkSync(`${journal.quarantinePath}.payload`);
        }
        catch { /* absent */ }
        if (!journalIsOwned(journalPath, journal.transactionId, journal.owner))
            return false;
        unlinkSync(journalPath);
        return true;
    }
    catch {
        return false;
    }
}
function recoveryGenerationsAuthorized(filePath, journal, authorizeState) {
    if (!authorizeState)
        return true;
    const paths = [
        filePath,
        ...(journal ? [journal.quarantinePath, `${journal.quarantinePath}.payload`] : []),
    ];
    let authenticatedJournalGeneration = journal === null;
    for (const path of paths) {
        if (!existsSync(path))
            continue;
        let raw;
        let state;
        try {
            raw = readFileSync(path, 'utf8');
            const parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
                return false;
            state = parsed;
        }
        catch {
            return false;
        }
        if (!authorizeState(state))
            return false;
        if (journal && (stateDigest(raw) === journal.originalDigest ||
            (journal.intent === 'publish' && stateDigest(raw) === journal.intendedDigest)))
            authenticatedJournalGeneration = true;
    }
    return authenticatedJournalGeneration;
}
/** Shared-home recovery claims contain no project identity, so pre-existing
 * claim publications are never attributable to the caller and must survive. */
function hasUnattributableRecoveryClaimArtifact(filePath, recoveryClaim) {
    const directory = dirname(filePath);
    const base = basename(filePath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tempPattern = new RegExp(`^${base}\\.emergency-recovery\\.claim\\.\\d+\\.[^.]+\\.[0-9a-f-]{36}\\.tmp$`, 'i');
    try {
        if (readdirSync(directory).some((name) => tempPattern.test(name))) {
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] hasUnattributable temp-match ${filePath}`);
            return true;
        }
        const claimPath = `${filePath}.emergency-recovery.claim`;
        if (!existsSync(claimPath)) {
            const result = recoveryClaim !== undefined;
            if (result && process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] hasUnattributable no-claim-file-but-recoveryClaim-set ${filePath}`);
            return result;
        }
        if (!recoveryClaim) {
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] hasUnattributable claim-file-exists-no-recoveryClaim ${filePath}`);
            return true;
        }
        const current = readRecoveryClaim(claimPath);
        const result = !current || !sameRecoveryClaim(current, recoveryClaim);
        if (result && process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] hasUnattributable claim-mismatch ${filePath} current=${JSON.stringify(current)} recoveryClaim=${JSON.stringify(recoveryClaim)}`);
        return result;
    }
    catch (error) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] hasUnattributable caught-error ${filePath} ${error?.message}`);
        return true;
    }
}
function sharedRecoveryArtifactsAuthorized(filePath, authorizeState, recoveryClaim) {
    if (!authorizeState)
        return true;
    if (hasUnattributableRecoveryClaimArtifact(filePath, recoveryClaim))
        return false;
    const journalPath = emergencyJournalPath(filePath);
    if (!existsSync(journalPath)) {
        if (!existsSync(filePath))
            return true;
        try {
            const state = JSON.parse(readFileSync(filePath, 'utf8'));
            return state !== null && typeof state === 'object' && !Array.isArray(state) && authorizeState(state);
        }
        catch {
            return false;
        }
    }
    const journal = readEmergencyJournal(journalPath);
    return journal !== null && recoveryGenerationsAuthorized(filePath, journal, authorizeState);
}
function emergencyReplaceAtRecoveryBoundary(filePath) {
    if (process.env.NODE_ENV !== 'test' || process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_PATH !== filePath || !process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_BASE64)
        return;
    try {
        const replacements = JSON.parse(Buffer.from(process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_BASE64, 'base64').toString('utf8'));
        const directory = dirname(filePath);
        for (const name of readdirSync(directory)) {
            if (name === basename(filePath) || name.startsWith(`${basename(filePath)}.emergency-`))
                unlinkSync(join(directory, name));
        }
        for (const replacement of replacements) {
            if (dirname(replacement.path) !== directory)
                throw new Error('invalid recovery replacement path');
            writeFileSync(replacement.path, replacement.content);
        }
    }
    finally {
        delete process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_PATH;
        delete process.env.OMC_TEST_EMERGENCY_RECOVERY_REPLACEMENT_BASE64;
    }
}
/** A dead transaction is recovered under a state-scoped, generation-verified exclusive claim. */
export function recoverEmergencyStateFile(filePath, options) {
    const pathSessionId = sessionOwnerFromStatePath(filePath);
    const authorizeState = options?.authorizeState ?? (pathSessionId
        ? (state) => {
            const owner = getStateSessionOwner(state);
            return owner === undefined || owner === pathSessionId;
        }
        : undefined);
    const journalPath = emergencyJournalPath(filePath);
    if (!existsSync(filePath) && !existsSync(journalPath))
        return true;
    // Prefilter before taking a claim so stale shared-home artifacts cannot be
    // reclaimed solely because their process owner is dead. Revalidate while
    // holding our own claim below.
    if (!sharedRecoveryArtifactsAuthorized(filePath, authorizeState)) {
        if (process.env.OMC_LOCK_DEBUG)
            console.error(`[lock-debug] recoverEmergency prefilter-false ${filePath}`);
        return false;
    }
    if (!existsSync(journalPath)) {
        if (!authorizeState)
            return reconcileEmergencyPublicationTemps(filePath);
        const claimPath = `${filePath}.emergency-recovery.claim`;
        const claim = acquireRecoveryClaim(claimPath);
        if (!claim) {
            if (process.env.OMC_LOCK_DEBUG)
                console.error(`[lock-debug] recoverEmergency no-journal-claim-null ${filePath}`);
            return false;
        }
        try {
            if (existsSync(journalPath) || !sharedRecoveryArtifactsAuthorized(filePath, authorizeState, claim)) {
                if (process.env.OMC_LOCK_DEBUG)
                    console.error(`[lock-debug] recoverEmergency no-journal-revalidate-false ${filePath}`);
                return false;
            }
            return reconcileEmergencyPublicationTemps(filePath, authorizeState);
        }
        finally {
            releaseRecoveryClaim(claimPath, claim);
        }
    }
    const journal = readEmergencyJournal(journalPath);
    if (!journal) {
        if (authorizeState)
            return false;
        const claimPath = `${filePath}.emergency-recovery.claim`;
        const claim = acquireRecoveryClaim(claimPath);
        if (!claim)
            return false;
        try {
            const generation = fileIdentity(journalPath);
            emergencyReplaceAtRecoveryBoundary(filePath);
            const current = readEmergencyJournal(journalPath);
            if (!recoveryGenerationsAuthorized(filePath, current, authorizeState))
                return true;
            if (!reconcileEmergencyPublicationTemps(filePath, authorizeState))
                return false;
            if (!generation || readEmergencyJournal(journalPath) !== null || !existsSync(filePath) || !sameFile(journalPath, generation))
                return false;
            unlinkSync(journalPath);
            return true;
        }
        catch {
            return false;
        }
        finally {
            releaseRecoveryClaim(claimPath, claim);
        }
    }
    const claimPath = `${filePath}.emergency-recovery.claim`;
    const claim = acquireRecoveryClaim(claimPath);
    if (!claim)
        return false;
    try {
        if (!sharedRecoveryArtifactsAuthorized(filePath, authorizeState, claim))
            return false;
        emergencyReplaceAtRecoveryBoundary(filePath);
        const current = readEmergencyJournal(journalPath);
        if (!recoveryGenerationsAuthorized(filePath, current, authorizeState))
            return true;
        if (!reconcileEmergencyPublicationTemps(filePath, authorizeState))
            return false;
        if (!current || current.quarantinePath !== `${filePath}.emergency-quarantine.${current.transactionId}` || isEmergencyOwnerLive(current.owner))
            return false;
        return recoverDeadEmergencyStateFile(filePath, authorizeState);
    }
    finally {
        releaseRecoveryClaim(claimPath, claim);
    }
}
/** Recover a previously interrupted emergency mutation while holding the recovery claim. */
function recoverDeadEmergencyStateFile(filePath, authorizeState) {
    const journalPath = emergencyJournalPath(filePath);
    if (!existsSync(journalPath))
        return true;
    const journal = readEmergencyJournal(journalPath);
    if (!journal || journal.quarantinePath !== `${filePath}.emergency-quarantine.${journal.transactionId}`)
        return false;
    if (isEmergencyOwnerLive(journal.owner))
        return false;
    if (!recoveryGenerationsAuthorized(filePath, journal, authorizeState))
        return true;
    const owned = () => journalIsOwned(journalPath, journal.transactionId, journal.owner);
    if (!owned())
        return false;
    const payloadPath = `${journal.quarantinePath}.payload`;
    const digest = (path) => {
        try {
            return stateDigest(readFileSync(path, 'utf8'));
        }
        catch {
            return null;
        }
    };
    if (journal.phase === 'preparing') {
        const complete = typeof journal.originalDigest === 'string' && (journal.intent === 'clear' || (journal.intent === 'publish' && typeof journal.intendedDigest === 'string'));
        if (!complete) {
            if (existsSync(journal.quarantinePath) || existsSync(payloadPath))
                return false;
            return removeOwnedEmergencyArtifacts(journalPath, journal, false);
        }
        const originalStillPrimary = !existsSync(journal.quarantinePath) && digest(filePath) === journal.originalDigest;
        if (journal.intent === 'publish' && digest(payloadPath) !== journal.intendedDigest) {
            return originalStillPrimary && removeOwnedEmergencyArtifacts(journalPath, journal, false);
        }
        if (journal.intent === 'clear' && existsSync(payloadPath)) {
            return originalStillPrimary && removeOwnedEmergencyArtifacts(journalPath, journal, false);
        }
        journal.phase = 'prepared';
        return writeEmergencyJournal(journalPath, journal) && recoverDeadEmergencyStateFile(filePath, authorizeState);
    }
    const originalDigest = journal.originalDigest;
    const intent = journal.intent;
    const intendedDigest = journal.intendedDigest;
    const hasPrimary = existsSync(filePath);
    const hasQuarantine = existsSync(journal.quarantinePath);
    const finalize = () => removeOwnedEmergencyArtifacts(journalPath, journal, hasQuarantine);
    if (hasPrimary && hasQuarantine) {
        if (intent === 'publish' && digest(filePath) === intendedDigest && digest(journal.quarantinePath) === originalDigest)
            return finalize();
        if (intent === 'publish' && digest(journal.quarantinePath) === originalDigest && isInterruptedPublication(filePath, payloadPath)) {
            // A crash during the exclusive publication left a truncated primary, and the
            // quarantined original is the only good copy. Move the partial file aside
            // (kept for inspection, never deleted), then restore the original exclusively.
            // Any other primary is a newer write and is left untouched below.
            const partialPath = `${filePath}.emergency-partial.${journal.transactionId}`;
            try {
                renameSync(filePath, partialPath);
                publishLockArtifact(journal.quarantinePath, filePath, readFileSync(journal.quarantinePath, 'utf8'));
            }
            catch {
                return false;
            }
            return removeOwnedEmergencyArtifacts(journalPath, journal, true);
        }
        // Otherwise the primary is an unrelated replacement. It wins; discard only this transaction.
        return removeOwnedEmergencyArtifacts(journalPath, journal, true);
    }
    if (hasPrimary) {
        // The transaction already completed, or an unrelated replacement won before
        // capture: the newer primary stays and only this journal is finished.
        // An unreadable primary (digest null) is not evidence of a replacement.
        const primaryDigest = digest(filePath);
        if (!hasQuarantine && (journal.phase === 'published' || (journal.phase === 'prepared' && primaryDigest !== null && primaryDigest !== originalDigest))) {
            return finalize();
        }
        if (!hasQuarantine && journal.phase === 'prepared' && primaryDigest === originalDigest) {
            if (intent === 'publish' && digest(payloadPath) !== intendedDigest)
                return false;
            if (!owned())
                return false;
            if (!captureAndUnlinkPrimary(filePath, journal.quarantinePath, originalDigest)) {
                if (owned() && existsSync(filePath) && existsSync(journal.quarantinePath) && digest(filePath) !== originalDigest) {
                    removeOwnedEmergencyArtifacts(journalPath, journal, true);
                }
                return false;
            }
            journal.phase = 'quarantined';
            return writeEmergencyJournal(journalPath, journal) && recoverDeadEmergencyStateFile(filePath, authorizeState);
        }
        return false;
    }
    if (!hasQuarantine) {
        return intent === 'clear' && journal.phase === 'published' && removeOwnedEmergencyArtifacts(journalPath, journal, false);
    }
    if (digest(journal.quarantinePath) !== originalDigest || !owned())
        return false;
    try {
        if (intent === 'clear')
            return removeOwnedEmergencyArtifacts(journalPath, journal, true);
        const payload = readFileSync(payloadPath, 'utf8');
        if (stateDigest(payload) !== intendedDigest || !owned())
            return false;
        publishLockArtifact(payloadPath, filePath, payload); // exclusive: never overwrite a replacement
        journal.phase = 'published';
        if (!writeEmergencyJournal(journalPath, journal))
            return false;
        return removeOwnedEmergencyArtifacts(journalPath, journal, true);
    }
    catch {
        return false;
    }
}
/**
 * True when the primary is empty or a byte prefix of the intended payload that is
 * shorter than it: the shape an interrupted exclusive publication leaves behind.
 * Any other primary is a newer write from another party and must not be replaced.
 */
function isInterruptedPublication(filePath, payloadPath) {
    let primary;
    let payload;
    try {
        primary = readFileSync(filePath);
        payload = readFileSync(payloadPath);
    }
    catch {
        return false;
    }
    return primary.length < payload.length && payload.subarray(0, primary.length).equals(primary);
}
function emergencyCrashAt(phase) {
    return process.env.NODE_ENV === 'test' && process.env.OMC_TEST_EMERGENCY_CRASH_PHASE === phase;
}
/** A writer that cannot capture its authenticated source relinquishes its claim. */
function abandonEmergencyJournal(journalPath, journal) {
    if (!journalIsOwned(journalPath, journal.transactionId, journal.owner))
        return;
    journal.owner = { ...journal.owner, pid: 999999999, processStart: 'abandoned' };
    try {
        atomicWriteJsonSync(journalPath, journal);
    }
    catch { /* original claim remains safe */ }
}
/** Test crashes must relinquish ownership; a real crashed process is not live. */
function abandonEmergencyJournalForTest(journalPath, journal) {
    if (!emergencyCrashAt('after-payload') && !emergencyCrashAt('before-rename') && !emergencyCrashAt('after-rename') && !emergencyCrashAt('after-publication') && !emergencyCrashAt('before-cleanup'))
        return;
    abandonEmergencyJournal(journalPath, journal);
}
function emergencyReplaceAfterPredicate(filePath) {
    if (process.env.NODE_ENV !== 'test' || process.env.OMC_TEST_EMERGENCY_REPLACEMENT_PATH !== filePath || !process.env.OMC_TEST_EMERGENCY_REPLACEMENT_BASE64)
        return;
    try {
        const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_EMERGENCY_REPLACEMENT_BASE64, 'base64').toString('utf8'));
        atomicWriteJsonSync(filePath, replacement);
    }
    finally {
        delete process.env.OMC_TEST_EMERGENCY_REPLACEMENT_PATH;
        delete process.env.OMC_TEST_EMERGENCY_REPLACEMENT_BASE64;
    }
}
function emergencyReplaceAtCaptureBoundary(filePath) {
    if (process.env.NODE_ENV !== 'test' || process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_PATH !== filePath || !process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_BASE64)
        return;
    try {
        const replacement = JSON.parse(Buffer.from(process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_BASE64, 'base64').toString('utf8'));
        atomicWriteJsonSync(filePath, replacement);
    }
    finally {
        delete process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_PATH;
        delete process.env.OMC_TEST_EMERGENCY_CAPTURE_REPLACEMENT_BASE64;
    }
}
export function emergencyMutateStateFileIf(filePath, predicate, transform, recoveryOptions) {
    if (!recoverEmergencyStateFile(filePath, recoveryOptions))
        return false;
    const owner = emergencyOwner();
    if (!owner)
        return false;
    const transactionId = randomUUID();
    const quarantinePath = `${filePath}.emergency-quarantine.${transactionId}`;
    const journalPath = emergencyJournalPath(filePath);
    const payloadPath = `${quarantinePath}.payload`;
    let journal = null;
    try {
        journal = { version: 1, transactionId, owner, quarantinePath, phase: 'preparing' };
        if (!createEmergencyJournal(journalPath, journal))
            return false;
        const owns = () => journal !== null && journalIsOwned(journalPath, transactionId, owner);
        if (!existsSync(filePath)) {
            removeOwnedEmergencyArtifacts(journalPath, journal, false);
            return false;
        }
        const originalRaw = readFileSync(filePath, 'utf8');
        const current = JSON.parse(originalRaw);
        if (!predicate(current)) {
            removeOwnedEmergencyArtifacts(journalPath, journal, false);
            return false;
        }
        const transformedRaw = transform ? JSON.stringify(transform(current)) : undefined;
        Object.assign(journal, {
            ...(getStateSessionOwner(current) ? { sessionOwner: getStateSessionOwner(current) } : {}),
            originalDigest: stateDigest(originalRaw),
            ...(transformedRaw === undefined ? { intent: 'clear' } : { intent: 'publish', intendedDigest: stateDigest(transformedRaw) }),
        });
        if (!owns() || !writeEmergencyJournal(journalPath, journal)) {
            if (!removeOwnedEmergencyArtifacts(journalPath, journal, false))
                abandonEmergencyJournal(journalPath, journal);
            return false;
        }
        if (transformedRaw !== undefined) {
            if (!owns())
                return false;
            if (!publishEmergencyFileExclusive(payloadPath, transformedRaw)) {
                if (!removeOwnedEmergencyArtifacts(journalPath, journal, false))
                    abandonEmergencyJournal(journalPath, journal);
                return false;
            }
            if (!owns())
                return false;
        }
        if (emergencyCrashAt('after-payload')) {
            abandonEmergencyJournalForTest(journalPath, journal);
            return false;
        }
        journal.phase = 'prepared';
        if (!writeEmergencyJournal(journalPath, journal)) {
            if (!removeOwnedEmergencyArtifacts(journalPath, journal, false))
                abandonEmergencyJournal(journalPath, journal);
            return false;
        }
        const authenticatedRaw = readFileSync(filePath, 'utf8');
        const authenticated = JSON.parse(authenticatedRaw);
        if (!owns() || stateDigest(authenticatedRaw) !== journal.originalDigest || !predicate(authenticated)) {
            removeOwnedEmergencyArtifacts(journalPath, journal, false);
            return false;
        }
        emergencyReplaceAfterPredicate(filePath);
        if (emergencyCrashAt('before-rename')) {
            abandonEmergencyJournalForTest(journalPath, journal);
            return false;
        }
        if (!owns() || !captureAndUnlinkPrimary(filePath, quarantinePath, journal.originalDigest)) {
            removeOwnedEmergencyArtifacts(journalPath, journal, true);
            return false;
        }
        journal.phase = 'quarantined';
        if (!writeEmergencyJournal(journalPath, journal)) {
            abandonEmergencyJournal(journalPath, journal);
            return false;
        }
        if (emergencyCrashAt('after-rename')) {
            abandonEmergencyJournalForTest(journalPath, journal);
            return false;
        }
        if (transformedRaw !== undefined) {
            if (!owns())
                return false;
            publishLockArtifact(payloadPath, filePath, transformedRaw);
            journal.phase = 'published';
            if (!writeEmergencyJournal(journalPath, journal)) {
                abandonEmergencyJournal(journalPath, journal);
                return false;
            }
            if (emergencyCrashAt('after-publication')) {
                abandonEmergencyJournalForTest(journalPath, journal);
                return false;
            }
        }
        else {
            journal.phase = 'published';
            if (!writeEmergencyJournal(journalPath, journal)) {
                abandonEmergencyJournal(journalPath, journal);
                return false;
            }
        }
        if (emergencyCrashAt('before-cleanup')) {
            abandonEmergencyJournalForTest(journalPath, journal);
            return false;
        }
        return removeOwnedEmergencyArtifacts(journalPath, journal, true);
    }
    catch {
        if (journal)
            abandonEmergencyJournal(journalPath, journal);
        return false;
    }
}
export function getStateSessionOwner(state) {
    if (!state || typeof state !== 'object') {
        return undefined;
    }
    const meta = state._meta;
    if (meta && typeof meta === 'object') {
        const metaSessionId = meta.sessionId;
        if (typeof metaSessionId === 'string' && metaSessionId) {
            return metaSessionId;
        }
    }
    const topLevelSessionId = state.session_id;
    return typeof topLevelSessionId === 'string' && topLevelSessionId
        ? topLevelSessionId
        : undefined;
}
export function canClearStateForSession(state, sessionId) {
    const ownerSessionId = getStateSessionOwner(state);
    return !ownerSessionId || ownerSessionId === sessionId;
}
// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
function resolveStateRoot(directory) {
    const baseDir = directory || process.cwd();
    const probe = probeGitTopLevel(baseDir);
    if (probe.status === 'ok')
        return probe.root;
    // Keep the confirmed non-Git directory as the identity input. Converting it
    // to HOME here is unsafe when HOME itself is a Git checkout: a later
    // getOmcRoot() call would reclassify HOME as that repository.
    if (probe.status === 'not_a_repository')
        return baseDir;
    throw new Error('Git probe failed while resolving runtime state root');
}
/**
 * Resolve the state file path for a given mode.
 * When sessionId is provided, returns the session-scoped path.
 * Otherwise returns the legacy (global) path.
 */
function resolveFile(mode, directory, sessionId) {
    const paths = resolveSessionStatePaths(mode, sessionId, resolveStateRoot(directory));
    return paths.sessionScoped || paths.legacy;
}
function getLegacyStateCandidates(mode, directory) {
    const baseDir = resolveStateRoot(directory);
    const normalizedName = mode.endsWith('-state') ? mode : `${mode}-state`;
    return [
        resolveSessionStatePaths(mode, undefined, baseDir).legacy,
        join(getOmcRoot(baseDir), `${normalizedName}.json`),
    ];
}
function getRuntimeArtifactCandidates(mode, directory, sessionId) {
    const baseDir = resolveStateRoot(directory);
    const stateRoot = join(getOmcRoot(baseDir), 'state');
    const artifactNames = [
        `${mode}-stop-breaker.json`,
        `${mode}-last-steer-at`,
        `${mode}-continue-steer.lock`,
    ];
    const candidateDirs = new Set([stateRoot]);
    if (sessionId) {
        candidateDirs.add(join(stateRoot, 'sessions', sessionId));
    }
    else {
        for (const sid of listSessionIds(baseDir)) {
            candidateDirs.add(join(stateRoot, 'sessions', sid));
        }
    }
    return [...candidateDirs].flatMap((dir) => artifactNames.map((name) => join(dir, name)));
}
/**
 * Capture every cleanup surface before a terminal request is consumed.
 * Missing/unreadable surfaces are deliberately not synthesized: a later
 * clear can only touch generations that were authenticated at this boundary.
 */
export function captureModeStateCleanup(mode, directory, sessionId) {
    const baseDir = resolveStateRoot(directory);
    const direct = captureStateFile(resolveFile(mode, directory, sessionId));
    const artifacts = getRuntimeArtifactCandidates(mode, baseDir, sessionId)
        .map(captureStateFile)
        .filter((candidate) => candidate !== null);
    const legacy = sessionId
        ? getLegacyStateCandidates(mode, baseDir)
            .map(captureStateFile)
            .filter((candidate) => candidate !== null)
        : [];
    return { direct, artifacts, legacy };
}
function discoverStateFile(path, extra = {}) {
    try {
        const state = JSON.parse(readFileSync(path, 'utf-8'));
        return {
            path,
            snapshot: JSON.stringify(state),
            state,
            ownerSessionId: getStateSessionOwner(state),
            workflowRunId: typeof state.workflowRunId === 'string' ? state.workflowRunId : undefined,
            ...extra,
        };
    }
    catch {
        return null;
    }
}
function hasAuthenticatedCompletionEvidence(path, sessionId) {
    try {
        const evidence = JSON.parse(readFileSync(path, 'utf-8'));
        return evidence.session_id === sessionId
            && typeof evidence.ended_at === 'string'
            && evidence.ended_at.trim().length > 0
            && Number.isFinite(Date.parse(evidence.ended_at));
    }
    catch {
        return false;
    }
}
export function findSessionOwnedStateCandidates(mode, sessionId, directory) {
    const matches = new Map();
    const baseDir = resolveStateRoot(directory);
    validateSessionId(sessionId);
    const expectedPath = resolveSessionStatePaths(mode, sessionId, baseDir).sessionScoped;
    const expected = discoverStateFile(expectedPath);
    if (expected && canClearStateForSession(expected.state, sessionId)) {
        matches.set(expectedPath, expected);
    }
    for (const sid of listSessionIds(baseDir)) {
        const candidatePath = resolveSessionStatePaths(mode, sid, baseDir).sessionScoped;
        const candidate = discoverStateFile(candidatePath);
        if (candidate?.ownerSessionId === sessionId)
            matches.set(candidatePath, candidate);
    }
    return [...matches.values()];
}
/**
 * Batched form of findSessionOwnedStateCandidates for every id in sessionIds.
 * Returns the same candidates in the same order as
 * sessionIds.flatMap((sid) => findSessionOwnedStateCandidates(mode, sid, directory)),
 * but resolves each session path and reads each state file once per call
 * instead of once per requested session (N x N for a broad clear).
 */
export function findSessionOwnedStateCandidatesForSessions(mode, sessionIds, directory) {
    const baseDir = resolveStateRoot(directory);
    const discoveries = new Map();
    const discover = (path) => {
        if (!discoveries.has(path))
            discoveries.set(path, discoverStateFile(path));
        return discoveries.get(path) ?? null;
    };
    // Build an index from ownerSessionId to list of discoveries in a single pass.
    // This eliminates the O(N^2) nested loop from the original flatMap approach.
    const indexByOwnerSessionId = new Map();
    const allListedSessionIds = listSessionIds(baseDir);
    for (const listedSid of allListedSessionIds) {
        // Use resolveSessionStatePaths branded path; validate gracefully.
        let sessionPath;
        try {
            sessionPath = resolveSessionStatePaths(mode, listedSid, baseDir).sessionScoped;
        }
        catch {
            // Invalid session id from listSessionIds (should not happen, but be defensive).
            continue;
        }
        const candidate = discover(sessionPath);
        if (candidate?.ownerSessionId) {
            if (!indexByOwnerSessionId.has(candidate.ownerSessionId)) {
                indexByOwnerSessionId.set(candidate.ownerSessionId, []);
            }
            indexByOwnerSessionId.get(candidate.ownerSessionId).push(candidate);
        }
    }
    // For each requested sessionId, emit its own expected path match, then the indexed owner matches.
    const results = [];
    const seenPaths = new Set();
    for (const sessionId of sessionIds) {
        // Use resolveSessionStatePaths branded path; validate gracefully.
        let expectedPath;
        try {
            expectedPath = resolveSessionStatePaths(mode, sessionId, baseDir).sessionScoped;
        }
        catch {
            // Invalid session id: skip this one.
            continue;
        }
        const matches = new Map();
        const expected = discover(expectedPath);
        if (expected && canClearStateForSession(expected.state, sessionId)) {
            matches.set(expectedPath, expected);
        }
        // Add indexed owner matches, maintaining dedup.
        for (const candidate of indexByOwnerSessionId.get(sessionId) ?? []) {
            matches.set(candidate.path, candidate);
        }
        // Emit in order, skip duplicates.
        for (const [path, discovery] of matches) {
            if (!seenPaths.has(path)) {
                results.push(discovery);
                seenPaths.add(path);
            }
        }
    }
    return results;
}
export function findSessionOwnedStateFiles(mode, sessionId, directory) {
    return findSessionOwnedStateCandidates(mode, sessionId, directory).map((candidate) => candidate.path);
}
/**
 * Find active session-scoped state files that are safe to treat as orphaned.
 *
 * A fresh `/cancel` invocation may run in a new Claude session id while the
 * state files that keep the Stop hook alive still live under the completed
 * session's directory.  We intentionally require durable completion evidence
 * (`.omc/sessions/{sessionId}.json`) before returning a sibling session's file
 * so active parallel sessions are not cleared just because their ids differ
 * from the caller's fresh cancel session.
 */
export function findCompletedSessionStateCandidates(mode, directory, requesterSessionId) {
    const matches = [];
    const baseDir = resolveStateRoot(directory);
    for (const sid of listSessionIds(baseDir)) {
        if (requesterSessionId && sid === requesterSessionId)
            continue;
        const completionEvidencePath = join(getOmcRoot(baseDir), 'sessions', `${sid}.json`);
        if (!hasAuthenticatedCompletionEvidence(completionEvidencePath, sid))
            continue;
        const candidatePath = resolveSessionStatePaths(mode, sid, baseDir).sessionScoped;
        const candidate = discoverStateFile(candidatePath, { completedSessionId: sid, completionEvidencePath });
        if (candidate?.state.active === true && candidate.ownerSessionId === sid)
            matches.push(candidate);
    }
    return matches;
}
export function findCompletedSessionStateFiles(mode, directory, requesterSessionId) {
    return findCompletedSessionStateCandidates(mode, directory, requesterSessionId).map((candidate) => candidate.path);
}
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/**
 * Write mode state to disk.
 *
 * - Ensures parent directories exist.
 * - Writes with mode 0o600 (owner-only) for security.
 * - Adds `_meta` envelope with write timestamp.
 *
 * @returns true on success, false on failure
 */
export function writeModeState(mode, state, directory, sessionId) {
    try {
        const baseDir = resolveStateRoot(directory);
        if (sessionId) {
            ensureSessionStateDir(sessionId, baseDir);
        }
        else {
            ensureOmcDir('state', baseDir);
        }
        const filePath = resolveFile(mode, directory, sessionId);
        // owner_pid is written at the top level (not only inside _meta) so external
        // hook scripts can perform process-liveness checks without parsing _meta.
        // Existing state shapes carry session_id at top level; owner_pid follows
        // the same convention. Readers that don't know the field ignore it.
        const ownerPid = typeof process.pid === 'number' ? process.pid : undefined;
        const envelope = {
            ...state,
            ...(ownerPid !== undefined && (state.owner_pid === undefined) ? { owner_pid: ownerPid } : {}),
            _meta: {
                written_at: new Date().toISOString(),
                mode,
                ...(sessionId ? { sessionId } : {}),
                ...(ownerPid !== undefined ? { ownerPid } : {}),
            },
        };
        if (sessionId) {
            return writeStateFileLockedCreateIf(filePath, current => current === null || canClearStateForSession(current, sessionId), () => envelope) === 'written';
        }
        return writeStateFileLocked(filePath, envelope);
    }
    catch {
        return false;
    }
}
/** Restore a mode state only when no newer state has been published. */
export function writeModeStateIfAbsent(mode, state, directory, sessionId) {
    try {
        const baseDir = resolveStateRoot(directory);
        if (sessionId)
            ensureSessionStateDir(sessionId, baseDir);
        else
            ensureOmcDir('state', baseDir);
        const result = writeStateFileLockedCreateIf(resolveFile(mode, directory, sessionId), current => current === null, () => state);
        return result === 'written';
    }
    catch {
        return false;
    }
}
/**
 * Read mode state from disk.
 *
 * When sessionId is provided, ONLY reads the session-scoped file (no legacy fallback)
 * to prevent cross-session state leakage.
 *
 * Strips the `_meta` envelope so callers get the original state shape.
 * Handles files written before _meta was introduced (no-op strip).
 * Callers can report read or parse errors via onReadError. Missing files are silent.
 *
 * @returns The parsed state (without _meta) or null if not found / unreadable.
 */
export function readModeState(mode, directory, sessionId, onReadError) {
    const filePath = resolveFile(mode, directory, sessionId);
    if (!onReadError && !existsSync(filePath)) {
        return null;
    }
    try {
        const content = readFileSync(filePath, 'utf-8');
        const parsed = JSON.parse(content);
        if (sessionId && parsed && typeof parsed === 'object' && !canClearStateForSession(parsed, sessionId)) {
            return null;
        }
        // Strip _meta envelope if present
        if (parsed && typeof parsed === 'object' && '_meta' in parsed) {
            const { _meta: _, ...rest } = parsed;
            return rest;
        }
        return parsed;
    }
    catch (error) {
        if (onReadError && error.code !== 'ENOENT') {
            onReadError(error);
        }
        return null;
    }
}
/** Read the persisted state envelope, retaining `_meta` for authorization checks. */
export function readModeStateWithMeta(mode, directory, sessionId) {
    const filePath = resolveFile(mode, directory, sessionId);
    if (!existsSync(filePath))
        return null;
    try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf-8'));
        if (sessionId && parsed && typeof parsed === 'object' && !canClearStateForSession(parsed, sessionId)) {
            return null;
        }
        return parsed;
    }
    catch {
        return null;
    }
}
/**
 * Clear (delete) a mode state file from disk.
 *
 * When sessionId is provided:
 * 1. Deletes the session-scoped file.
 * 2. Ghost-legacy cleanup: also removes the legacy file if it belongs to
 *    this session or has no session_id (orphaned).
 *
 * @returns true on success (or file already absent), false on failure.
 */
export function clearModeStateFile(mode, directory, sessionId, expectedState, cleanupSnapshot) {
    let success = true;
    const baseDir = resolveStateRoot(directory);
    const captured = expectedState
        ? cleanupSnapshot ?? captureModeStateCleanup(mode, baseDir, sessionId)
        : undefined;
    const unlinkIfPresent = (filePath) => {
        if (!clearStateFileLocked(filePath))
            success = false;
    };
    const unlinkCapturedIfPresent = (candidate) => {
        if (!clearStateFileLocked(candidate.path, candidate.generation))
            success = false;
    };
    const markUncapturedPresent = (paths, capturedPaths) => {
        for (const path of paths) {
            if (existsSync(path) && !capturedPaths.has(path))
                success = false;
        }
    };
    if (sessionId) {
        const directPath = resolveFile(mode, directory, sessionId);
        if (expectedState) {
            if (!captured?.direct)
                return false;
            const expectedSnapshot = JSON.stringify(Object.fromEntries(Object.entries(expectedState).filter(([key]) => key !== '_meta')));
            const result = clearStateFileLockedIf(directPath, (current) => canClearStateForSession(current, sessionId)
                && JSON.stringify(Object.fromEntries(Object.entries(current).filter(([key]) => key !== '_meta'))) === expectedSnapshot, undefined, captured.direct.generation);
            if (result === 'failed' || (result === 'skipped' && existsSync(directPath)))
                return false;
            const artifactPaths = getRuntimeArtifactCandidates(mode, baseDir, sessionId);
            const artifactPathsCaptured = new Set(captured.artifacts.map(candidate => candidate.path));
            markUncapturedPresent(artifactPaths, artifactPathsCaptured);
            for (const candidate of captured.artifacts)
                unlinkCapturedIfPresent(candidate);
            const legacyPaths = getLegacyStateCandidates(mode, baseDir);
            const legacyPathsCaptured = new Set(captured.legacy.map(candidate => candidate.path));
            for (const legacyPath of legacyPaths) {
                if (!existsSync(legacyPath) || legacyPathsCaptured.has(legacyPath))
                    continue;
                try {
                    const current = JSON.parse(readFileSync(legacyPath, 'utf8'));
                    if (canClearStateForSession(current, sessionId))
                        success = false;
                }
                catch {
                    // Preserve unreadable/foreign legacy state exactly as the historical
                    // ghost cleanup path does.
                }
            }
            for (const candidate of captured.legacy) {
                try {
                    const observed = JSON.parse(candidate.raw);
                    if (!canClearStateForSession(observed, sessionId))
                        continue;
                    const observedSnapshot = JSON.stringify(observed);
                    const legacyResult = clearStateFileLockedIf(candidate.path, (current) => canClearStateForSession(current, sessionId) && JSON.stringify(current) === observedSnapshot, undefined, candidate.generation);
                    if (legacyResult === 'failed') {
                        success = false;
                    }
                    else if (legacyResult === 'skipped' && existsSync(candidate.path)) {
                        try {
                            const current = JSON.parse(readFileSync(candidate.path, 'utf8'));
                            if (canClearStateForSession(current, sessionId))
                                success = false;
                        }
                        catch {
                            // Preserve unreadable/foreign replacements.
                        }
                    }
                }
                catch {
                    success = false;
                }
            }
        }
        else {
            const directResult = clearStateFileLockedIf(directPath, current => canClearStateForSession(current, sessionId));
            // Historical behaviour, kept from dev: a refused direct clear is recorded as
            // failure, and the mode's runtime artifacts are still removed below. The
            // expected-state branch above returns early instead.
            if (directResult === 'failed' || (directResult === 'skipped' && existsSync(directPath)))
                success = false;
            for (const artifactPath of getRuntimeArtifactCandidates(mode, baseDir, sessionId)) {
                unlinkIfPresent(artifactPath);
            }
        }
    }
    else if (expectedState) {
        const directPath = resolveFile(mode, directory);
        if (!captured?.direct)
            return false;
        const expectedSnapshot = JSON.stringify(Object.fromEntries(Object.entries(expectedState).filter(([key]) => key !== '_meta')));
        const result = clearStateFileLockedIf(directPath, (current) => JSON.stringify(Object.fromEntries(Object.entries(current).filter(([key]) => key !== '_meta'))) === expectedSnapshot, undefined, captured.direct.generation);
        if (result === 'failed' || (result === 'skipped' && existsSync(directPath)))
            return false;
        const artifactPaths = getRuntimeArtifactCandidates(mode, baseDir);
        const artifactPathsCaptured = new Set(captured.artifacts.map(candidate => candidate.path));
        markUncapturedPresent(artifactPaths, artifactPathsCaptured);
        for (const candidate of captured.artifacts)
            unlinkCapturedIfPresent(candidate);
    }
    else {
        for (const legacyPath of getLegacyStateCandidates(mode, baseDir))
            unlinkIfPresent(legacyPath);
        for (const sid of listSessionIds(baseDir))
            unlinkIfPresent(resolveSessionStatePaths(mode, sid, baseDir).sessionScoped);
        for (const artifactPath of getRuntimeArtifactCandidates(mode, baseDir))
            unlinkIfPresent(artifactPath);
    }
    // Ghost-legacy cleanup: if sessionId provided, also check legacy path.
    // Expected-state clears already process only their pre-captured legacy
    // generations above; recapturing here would make a replacement deletable.
    if (sessionId && !expectedState) {
        for (const legacyPath of getLegacyStateCandidates(mode, baseDir)) {
            if (!existsSync(legacyPath)) {
                continue;
            }
            try {
                const observed = JSON.parse(readFileSync(legacyPath, 'utf-8'));
                if (!canClearStateForSession(observed, sessionId))
                    continue;
                const observedSnapshot = JSON.stringify(observed);
                const result = clearStateFileLockedIf(legacyPath, (current) => canClearStateForSession(current, sessionId) && JSON.stringify(current) === observedSnapshot);
                if (result === 'failed')
                    success = false;
            }
            catch {
                // Can't read/parse — leave it alone.
            }
        }
    }
    return success;
}
