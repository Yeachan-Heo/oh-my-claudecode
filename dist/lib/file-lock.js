/**
 * Cross-process advisory file locking for shared-memory coordination.
 *
 * Uses O_CREAT|O_EXCL (exclusive-create) for atomic lock acquisition.
 * The kernel guarantees at most one process succeeds in creating the file.
 * Includes PID and start-identity based stale lock detection and automatic reaping.
 *
 * Provides both synchronous and asynchronous variants:
 * - Sync: for notepad (readFileSync-based) and state operations
 * - Async: for project-memory operations
 */
import { openSync, closeSync, unlinkSync, writeSync, readFileSync, readdirSync, readlinkSync, statSync, constants as fsConstants, } from "fs";
import { spawnSync } from "child_process";
import * as path from "path";
import { readRegularFile } from "../../scripts/lib/regular-file.mjs";
import { ensureDirSync } from "./atomic-write.js";
import { getProcessStartIdentitySync, isProcessAlive } from "../platform/index.js";
// ============================================================================
// Constants
// ============================================================================
const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 50;
const NOT_STALE = { stale: false };
const STALE = { stale: true, judgedPayload: null };
/** True when the PID names a live process: it exists and, on Linux, is not a zombie. */
function isLiveProcess(pid) {
    if (!isProcessAlive(pid))
        return false;
    if (process.platform === 'linux') {
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
            const closeParen = stat.lastIndexOf(')');
            const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : '';
            if (state === 'Z' || state === 'X')
                return false;
        }
        catch {
            // /proc unavailable -- signal 0 result stands.
        }
    }
    return true;
}
let ownStartIdentity = null;
/**
 * Lock payloads record and trust a start identity on every platform except Windows, where its PowerShell probe (3 s timeout) would run in every short-lived hook process.
 */
function recordsStartIdentity() {
    return process.platform !== 'win32';
}
let ownNamespace = null;
/**
 * PID namespace of this process, read from /proc/self/ns/pid on Linux. Read once per process and reused for every lock it writes.
 * Null elsewhere: macOS has no PID namespaces, so its locks carry no namespace.
 */
function ownPidNamespace() {
    if (process.platform !== 'linux')
        return null;
    if (ownNamespace === null || ownNamespace.pid !== process.pid) {
        let ns = null;
        try {
            ns = readlinkSync('/proc/self/ns/pid');
        }
        catch {
            // /proc unavailable -- no namespace is recorded, so a live PID keeps the lock.
        }
        ownNamespace = { pid: process.pid, ns };
    }
    return ownNamespace.ns;
}
/**
 * Start identity of this process. Read once per process and reused for every lock it writes.
 */
function ownProcessStartIdentity() {
    if (!recordsStartIdentity())
        return null;
    if (ownStartIdentity === null || ownStartIdentity.pid !== process.pid) {
        ownStartIdentity = { pid: process.pid, identity: getProcessStartIdentitySync(process.pid) };
    }
    return ownStartIdentity.identity;
}
/**
 * True only when a recorded start identity is readable now and differs from the recorded one, and the lock was written in the
 * same PID namespace as this process (on Linux a missing or different namespace on either side keeps the live PID holding the lock;
 * macOS compares as before, but a lock that carries a Linux namespace is never compared there).
 * An unknown identity on either side never proves PID reuse.
 */
function isReusedPid(pid, recordedStart, recordedNs) {
    if (recordedStart === null)
        return false;
    if (process.platform === 'linux') {
        const ownNs = ownPidNamespace();
        if (ownNs === null || recordedNs !== ownNs)
            return false;
    }
    else if (recordedNs !== null) {
        return false;
    }
    const current = getProcessStartIdentitySync(pid);
    return current !== null && current !== recordedStart;
}
function hasLiveProcessWithToken(token) {
    let entries;
    try {
        entries = readdirSync('/proc');
    }
    catch {
        return false;
    }
    const needle = `OMC_FLEET_GH_TOKEN=${token}`;
    for (const entry of entries) {
        if (!/^\d+$/.test(entry))
            continue;
        const pid = Number(entry);
        if (pid === process.pid || !isLiveProcess(pid))
            continue;
        try {
            const env = readFileSync(`/proc/${pid}/environ`, "utf-8");
            if (env.split('\0').includes(needle))
                return true;
        }
        catch {
            // Unreadable environment is not a match.
        }
    }
    return false;
}
function ticksOf(identity) {
    return identity ? /^ticks:(\d+)$/.exec(identity)?.[1] ?? null : null;
}
function hasLiveWindowsDescendant(parentPid, lifetime) {
    try {
        const filters = [`$_.ProcessId -ne ${parentPid}`];
        if (lifetime?.afterTicks) {
            filters.push(`$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -ge ${lifetime.afterTicks}`);
        }
        if (lifetime?.beforeTicks) {
            filters.push(`$_.CreationDate -ne $null -and ([DateTime]$_.CreationDate).ToUniversalTime().Ticks -lt ${lifetime.beforeTicks}`);
        }
        const cmd = `$ErrorActionPreference = 'Stop'; $c = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${parentPid}" -ErrorAction Stop | Where-Object { ${filters.join(' -and ')} }); if ($c.Count -gt 0) { 'yes' } else { 'no' }`;
        const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
            encoding: 'utf8', timeout: 3000, windowsHide: true,
        });
        // Fail closed: only a successful, silent, explicit negative probe proves no descendant remains.
        return !(result.status === 0 && (result.stdout ?? '').trim() === 'no' && (result.stderr ?? '').trim() === '');
    }
    catch {
        return true;
    }
}
function hasLiveRelatedProcess(pidFiles, incompleteGraceMs) {
    if (!pidFiles)
        return false;
    for (const pidFile of pidFiles) {
        try {
            const raw = readFileSync(pidFile, "utf-8").trim();
            let pid = null;
            let start = null;
            let token = null;
            let wrapperPid = null;
            let wrapperStart = null;
            try {
                const parsed = JSON.parse(raw);
                // An explicit completed marker is not an ownership fence even if its removal failed.
                if (parsed && typeof parsed === 'object' && parsed.cleanupPending === false)
                    continue;
                if (parsed && typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
                    pid = parsed.pid;
                    if (typeof parsed.start === "string" && parsed.start.length > 0)
                        start = parsed.start;
                    if (typeof parsed.token === "string" && parsed.token.length > 0)
                        token = parsed.token;
                }
                if (parsed && typeof parsed.wrapperPid === "number" && Number.isInteger(parsed.wrapperPid) && parsed.wrapperPid > 0) {
                    wrapperPid = parsed.wrapperPid;
                    if (typeof parsed.wrapperStart === "string" && parsed.wrapperStart.length > 0)
                        wrapperStart = parsed.wrapperStart;
                }
            }
            catch {
                // Non-JSON payloads are treated as in-flight markers below.
            }
            if (wrapperPid !== null) {
                if (isLiveProcess(wrapperPid)) {
                    if (wrapperStart === null)
                        return true;
                    const currentWrapper = getProcessStartIdentitySync(wrapperPid);
                    if (currentWrapper === null || currentWrapper === wrapperStart)
                        return true;
                }
            }
            if (pid !== null) {
                let identityMismatch = false;
                let replacementStart = null;
                if (isLiveProcess(pid)) {
                    if (start === null)
                        return true;
                    const current = getProcessStartIdentitySync(pid);
                    if (current === null || current === start)
                        return true;
                    identityMismatch = true;
                    replacementStart = current;
                }
                if (token !== null && hasLiveProcessWithToken(token))
                    return true;
                // Check descendants even after PID reuse: a pre-reuse child keeps the old ParentProcessId.
                // When the PID was reused, keep only descendants created during the recorded wrapper's lifetime.
                if (process.platform === 'win32' && hasLiveWindowsDescendant(pid, {
                    afterTicks: ticksOf(start),
                    beforeTicks: identityMismatch ? ticksOf(replacementStart) : null,
                }))
                    return true;
                continue;
            }
            if (token !== null && hasLiveProcessWithToken(token))
                return true;
            const ageMs = Date.now() - statSync(pidFile).mtimeMs;
            if (ageMs < incompleteGraceMs)
                return true;
        }
        catch (err) {
            if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
                continue;
            }
            // Non-ENOENT read/stat failure leaves child ownership unknown: retain the lock.
            return true;
        }
    }
    return false;
}
/**
 * Check if an existing lock file is stale.
 * A lock is stale if older than staleLockMs AND its owner is dead: the PID is gone, or the PID is alive
 * with a different start identity than the one recorded in the lock (the PID was reused, see isReusedPid).
 */
function isLockStale(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles) {
    try {
        const stat = statSync(lockPath);
        if (!stat.isFile())
            return STALE;
        const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
        if (ageMs < staleLockMs)
            return NOT_STALE;
        // Establish owner death before sampling its related children: a live owner may still publish a child.
        let raw = null;
        let ownerPid = null;
        let ownerStart = null;
        let ownerNs = null;
        try {
            raw = readRegularFile(lockPath);
            const payload = JSON.parse(raw);
            if (payload && typeof payload.pid === "number" && payload.pid > 0)
                ownerPid = payload.pid;
            if (recordsStartIdentity() && payload && typeof payload.start === "string" && payload.start.length > 0)
                ownerStart = payload.start;
            if (payload && typeof payload.ns === "string" && payload.ns.length > 0)
                ownerNs = payload.ns;
        }
        catch {
            // Incomplete, unreadable, or non-regular payload -- fall through to the grace period.
        }
        if (ownerPid !== null) {
            const live = isLiveProcess(ownerPid);
            if (live && !isReusedPid(ownerPid, ownerStart, ownerNs))
                return NOT_STALE;
            if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs))
                return NOT_STALE;
            return { stale: true, judgedPayload: raw };
        }
        if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs))
            return NOT_STALE;
        return ageMs >= incompleteGraceMs ? { stale: true, judgedPayload: raw } : NOT_STALE;
    }
    catch {
        // Lock file disappeared -- not stale, just gone
        return NOT_STALE;
    }
}
/**
 * Remove a stale lock file. EACCES, EPERM and EROFS reach the caller: a stale lock that cannot be removed must not look held.
 * On win32 EACCES and EPERM mean another process has the file open, so they are swallowed there. Any other error (ENOENT: another
 * process already reaped it) is swallowed.
 */
function unlinkStaleLock(lockPath) {
    try {
        unlinkSync(lockPath);
    }
    catch (err) {
        const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
        const readOnly = code === "EROFS" || ((code === "EACCES" || code === "EPERM") && process.platform !== "win32");
        if (readOnly)
            throw err;
    }
}
/**
 * Remove a lock file judged stale only while its content is still the judged payload. A different payload means a live lock
 * took the path after the judgement, so it is kept and the caller treats the lock as held. A file already gone counts as removed.
 * The read and the unlink are separate calls: another process can replace the file between them. Closing that window would need
 * an atomic rename, which this lock does not use.
 */
function unlinkIfUnchanged(lockPath, judgedPayload) {
    let current;
    try {
        current = readRegularFile(lockPath);
    }
    catch (err) {
        return err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT";
    }
    if (current !== judgedPayload)
        return false;
    unlinkStaleLock(lockPath);
    return true;
}
/**
 * Derive the lock file path from a data file path.
 * e.g. /path/to/data.json -> /path/to/data.json.lock
 */
export function lockPathFor(filePath) {
    return filePath + ".lock";
}
// ============================================================================
// Synchronous API
// ============================================================================
/**
 * Try to acquire an exclusive file lock (synchronous, single attempt).
 *
 * Creates a lock file adjacent to the target using O_CREAT|O_EXCL.
 * On first failure due to EEXIST, checks for staleness and retries once.
 *
 * @returns LockHandle on success, null if lock is held
 */
function tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles) {
    ensureDirSync(path.dirname(lockPath));
    // A tracked effect child still owns this lock even if the lock file was released after an unconfirmed cleanup.
    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs))
        return null;
    const createLock = () => {
        // Read the identity before O_EXCL creates the file, so the lock file is never observable empty.
        const start = ownProcessStartIdentity();
        const ns = ownPidNamespace();
        const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
        try {
            const payload = JSON.stringify({
                pid: process.pid,
                timestamp: Date.now(),
                ...(start ? { start } : {}),
                ...(ns ? { ns } : {}),
            });
            writeSync(fd, payload, null, "utf-8");
        }
        catch (writeErr) {
            try {
                closeSync(fd);
            }
            catch { /* already closed */ }
            try {
                unlinkSync(lockPath);
            }
            catch { /* best effort */ }
            throw writeErr;
        }
        // Recheck under the lock we just created: a child fence published between the preflight and open must win.
        if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) {
            try {
                closeSync(fd);
            }
            catch { /* already closed */ }
            try {
                unlinkSync(lockPath);
            }
            catch { /* best effort */ }
            return null;
        }
        return { fd, path: lockPath };
    };
    try {
        return createLock();
    }
    catch (err) {
        if (err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "EEXIST") {
            // Lock file exists — check if stale
            const verdict = isLockStale(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
            if (!verdict.stale)
                return null;
            if (verdict.judgedPayload !== null) {
                // Remove only the judged payload: a fresh live lock may have taken the path since the judgement.
                if (!unlinkIfUnchanged(lockPath, verdict.judgedPayload))
                    return null;
            }
            else {
                unlinkStaleLock(lockPath);
            }
            // Immediately retry a single time after reaping stale lock
            try {
                return createLock();
            }
            catch {
                // Another process won the race — lock is legitimately held
                return null;
            }
        }
        throw err;
    }
}
/**
 * Acquire an exclusive file lock with optional retry/timeout (synchronous).
 *
 * @param lockPath Path for the lock file
 * @param opts Lock options
 * @returns FileLockHandle on success, null if lock could not be acquired
 */
export function acquireFileLockSync(lockPath, opts) {
    const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
    const relatedPidFiles = opts?.relatedPidFiles;
    const timeoutMs = opts?.timeoutMs ?? 0;
    const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
    if (handle || timeoutMs <= 0)
        return handle;
    // Retry loop — try Atomics.wait (works in Workers), fall back to spin for main thread
    const deadline = Date.now() + timeoutMs;
    const sharedBuf = new SharedArrayBuffer(4);
    const sharedArr = new Int32Array(sharedBuf);
    while (Date.now() < deadline) {
        const waitMs = Math.min(retryDelayMs, deadline - Date.now());
        try {
            Atomics.wait(sharedArr, 0, 0, waitMs);
        }
        catch {
            // Main thread: Atomics.wait throws — brief spin instead (capped at retryDelayMs)
            const waitUntil = Date.now() + waitMs;
            while (Date.now() < waitUntil) { /* spin */ }
        }
        const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
        if (retryHandle)
            return retryHandle;
    }
    return null;
}
/**
 * Release a previously acquired file lock (synchronous).
 */
export function releaseFileLockSync(handle) {
    try {
        closeSync(handle.fd);
    }
    catch {
        /* already closed */
    }
    try {
        unlinkSync(handle.path);
    }
    catch {
        /* already removed */
    }
}
/**
 * Execute a function while holding an exclusive file lock (synchronous).
 *
 * @param lockPath Path for the lock file
 * @param fn Function to execute under lock
 * @param opts Lock options
 * @returns The function's return value
 * @throws Error if the lock cannot be acquired
 */
export function withFileLockSync(lockPath, fn, opts) {
    const handle = acquireFileLockSync(lockPath, opts);
    if (!handle) {
        throw new Error(`Failed to acquire file lock: ${lockPath}`);
    }
    try {
        return fn();
    }
    finally {
        releaseFileLockSync(handle);
    }
}
// ============================================================================
// Asynchronous API
// ============================================================================
/**
 * Sleep for a given number of milliseconds (async).
 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Acquire an exclusive file lock with optional retry/timeout (asynchronous).
 *
 * @param lockPath Path for the lock file
 * @param opts Lock options
 * @returns FileLockHandle on success, null if lock could not be acquired
 */
export async function acquireFileLock(lockPath, opts) {
    const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
    const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
    const relatedPidFiles = opts?.relatedPidFiles;
    const timeoutMs = opts?.timeoutMs ?? 0;
    const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
    if (handle || timeoutMs <= 0)
        return handle;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        await sleep(Math.min(retryDelayMs, deadline - Date.now()));
        const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles);
        if (retryHandle)
            return retryHandle;
    }
    return null;
}
/**
 * Release a previously acquired file lock (async-compatible, delegates to sync).
 */
export function releaseFileLock(handle) {
    releaseFileLockSync(handle);
}
/**
 * Execute an async function while holding an exclusive file lock.
 *
 * @param lockPath Path for the lock file
 * @param fn Async function to execute under lock
 * @param opts Lock options
 * @returns The function's return value
 * @throws Error if the lock cannot be acquired
 */
export async function withFileLock(lockPath, fn, opts) {
    const handle = await acquireFileLock(lockPath, opts);
    if (!handle) {
        throw new Error(`Failed to acquire file lock: ${lockPath}`);
    }
    try {
        return await fn();
    }
    finally {
        releaseFileLock(handle);
    }
}
