/**
 * Cross-process advisory file locking for shared-memory coordination.
 *
 * Uses O_CREAT|O_EXCL (exclusive-create) for atomic lock acquisition.
 * The kernel guarantees at most one process succeeds in creating the file.
 * Includes PID-based stale lock detection and automatic reaping.
 *
 * Provides both synchronous and asynchronous variants:
 * - Sync: for notepad (readFileSync-based) and state operations
 * - Async: for project-memory operations
 */

import {
  openSync,
  closeSync,
  unlinkSync,
  writeSync,
  readFileSync,
  readdirSync,
  statSync,
  constants as fsConstants,
} from "fs";
import { spawnSync } from "child_process";
import * as path from "path";
import { readRegularFile } from "../../scripts/lib/regular-file.mjs";
import { ensureDirSync } from "./atomic-write.js";
import { getProcessStartIdentitySync, isProcessAlive } from "../platform/index.js";

// ============================================================================
// Types
// ============================================================================

/** Handle returned by lock acquisition; pass to release. */
export interface FileLockHandle {
  fd: number;
  path: string;
}

/** Options for lock acquisition. */
export interface FileLockOptions {
  /** Maximum time (ms) to wait for lock acquisition. 0 = single attempt. Default: 0 */
  timeoutMs?: number;
  /** Delay (ms) between retry attempts. Default: 50 */
  retryDelayMs?: number;
  /** Age (ms) after which a lock held by a dead PID is considered stale. Default: 30000 */
  staleLockMs?: number;
  /** Age (ms) an incomplete or unreadable lock payload must reach before it is reaped. Default: staleLockMs */
  incompleteGraceMs?: number;
  /** Files holding PIDs of subprocesses owned by the lock holder; a live PID or fresh non-PID marker keeps the lock held. */
  relatedPidFiles?: string[];
  /** Record this process's start identity in the lock, so a reader can tell a reused PID from the holder. Default: false */
  recordOwnerStart?: boolean;
}

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_STALE_LOCK_MS = 30_000;
const DEFAULT_RETRY_DELAY_MS = 50;

// ============================================================================
// Internal helpers
// ============================================================================

/**
 * The lock payload. A holder that asks for it also records its start identity, so a reader can tell that the PID now
 * belongs to another process. Without the flag the payload is the same as before.
 */
function lockPayload(recordOwnerStart: boolean): string {
  const processStart = recordOwnerStart ? getProcessStartIdentitySync(process.pid) : null;
  const payload = processStart === null
    ? { pid: process.pid, timestamp: Date.now() }
    : { pid: process.pid, timestamp: Date.now(), processStart };
  return JSON.stringify(payload);
}

/**
 * True when the PID now belongs to another process: the lock recorded a start identity and the PID's identity differs.
 * A lock without a recorded identity, or a PID whose identity cannot be read, is judged by the PID alone.
 */
function pidReused(pid: number, processStart: unknown): boolean {
  if (typeof processStart !== "string") return false;
  const current = getProcessStartIdentitySync(pid);
  return current !== null && current !== processStart;
}

/**
 * Check if an existing lock file is stale.
 * A lock is stale if older than staleLockMs AND the owning PID is dead.
 */
function isLiveProcess(pid: number): boolean {
  if (!isProcessAlive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
      const closeParen = stat.lastIndexOf(')');
      const state = closeParen >= 0 ? stat.charAt(closeParen + 2) : '';
      if (state === 'Z' || state === 'X') return false;
    } catch {
      // /proc unavailable -- signal 0 result stands.
    }
  }
  return true;
}

function hasLiveProcessWithToken(token: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return false;
  }
  const needle = `OMC_FLEET_GH_TOKEN=${token}`;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || !isLiveProcess(pid)) continue;
    try {
      const env = readFileSync(`/proc/${pid}/environ`, "utf-8");
      if (env.split('\0').includes(needle)) return true;
    } catch {
      // Unreadable environment is not a match.
    }
  }
  return false;
}

function ticksOf(identity: string | null): string | null {
  return identity ? /^ticks:(\d+)$/.exec(identity)?.[1] ?? null : null;
}

function hasLiveWindowsDescendant(
  parentPid: number,
  lifetime?: { afterTicks: string | null; beforeTicks: string | null },
): boolean {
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
  } catch {
    return true;
  }
}

function hasLiveRelatedProcess(pidFiles: string[] | undefined, incompleteGraceMs: number): boolean {
  if (!pidFiles) return false;
  for (const pidFile of pidFiles) {
    try {
      const raw = readFileSync(pidFile, "utf-8").trim();
      let pid: number | null = null;
      let start: string | null = null;
      let token: string | null = null;
      let wrapperPid: number | null = null;
      let wrapperStart: string | null = null;
      try {
        const parsed = JSON.parse(raw) as {
          pid?: unknown; start?: unknown; token?: unknown; cleanupPending?: unknown;
          wrapperPid?: unknown; wrapperStart?: unknown;
        } | null;
        // An explicit completed marker is not an ownership fence even if its removal failed.
        if (parsed && typeof parsed === 'object' && parsed.cleanupPending === false) continue;
        if (parsed && typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          pid = parsed.pid;
          if (typeof parsed.start === "string" && parsed.start.length > 0) start = parsed.start;
          if (typeof parsed.token === "string" && parsed.token.length > 0) token = parsed.token;
        }
        if (parsed && typeof parsed.wrapperPid === "number" && Number.isInteger(parsed.wrapperPid) && parsed.wrapperPid > 0) {
          wrapperPid = parsed.wrapperPid;
          if (typeof parsed.wrapperStart === "string" && parsed.wrapperStart.length > 0) wrapperStart = parsed.wrapperStart;
        }
      } catch {
        // Non-JSON payloads are treated as in-flight markers below.
      }
      if (wrapperPid !== null) {
        if (isLiveProcess(wrapperPid)) {
          if (wrapperStart === null) return true;
          const currentWrapper = getProcessStartIdentitySync(wrapperPid);
          if (currentWrapper === null || currentWrapper === wrapperStart) return true;
        }
      }
      if (pid !== null) {
        let identityMismatch = false;
        let replacementStart: string | null = null;
        if (isLiveProcess(pid)) {
          if (start === null) return true;
          const current = getProcessStartIdentitySync(pid);
          if (current === null || current === start) return true;
          identityMismatch = true;
          replacementStart = current;
        }
        if (token !== null && hasLiveProcessWithToken(token)) return true;
        // Check descendants even after PID reuse: a pre-reuse child keeps the old ParentProcessId.
        // When the PID was reused, keep only descendants created during the recorded wrapper's lifetime.
        if (process.platform === 'win32' && hasLiveWindowsDescendant(pid, {
          afterTicks: ticksOf(start),
          beforeTicks: identityMismatch ? ticksOf(replacementStart) : null,
        })) return true;
        continue;
      }
      if (token !== null && hasLiveProcessWithToken(token)) return true;
      const ageMs = Date.now() - statSync(pidFile).mtimeMs;
      if (ageMs < incompleteGraceMs) return true;
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'ENOENT') {
        continue;
      }
      // Non-ENOENT read/stat failure leaves child ownership unknown: retain the lock.
      return true;
    }
  }
  return false;
}

function isLockStale(
  lockPath: string,
  staleLockMs: number,
  incompleteGraceMs: number,
  relatedPidFiles?: string[],
): boolean {
  try {
    const stat = statSync(lockPath);
    if (!stat.isFile()) return true;
    const ageMs = Math.max(0, Date.now() - stat.mtimeMs);
    if (ageMs < staleLockMs) return false;

    // Establish owner death before sampling its related children: a live owner may still publish a child.
    let ownerPid: number | null = null;
    let ownerStart: unknown;
    try {
      const raw = readRegularFile(lockPath);
      const payload = JSON.parse(raw) as { pid?: number; processStart?: unknown } | null;
      if (payload && typeof payload.pid === "number" && payload.pid > 0) {
        ownerPid = payload.pid;
        ownerStart = payload.processStart;
      }
    } catch {
      // Incomplete, unreadable, or non-regular payload -- fall through to the grace period.
    }

    if (ownerPid !== null) {
      if (isLiveProcess(ownerPid) && !pidReused(ownerPid, ownerStart)) return false;
      if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return false;
      return true;
    }

    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return false;
    return ageMs >= incompleteGraceMs;
  } catch {
    // Lock file disappeared -- not stale, just gone
    return false;
  }
}

/**
 * Derive the lock file path from a data file path.
 * e.g. /path/to/data.json -> /path/to/data.json.lock
 */
export function lockPathFor(filePath: string): string {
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
function tryAcquireSync(
  lockPath: string,
  staleLockMs: number,
  incompleteGraceMs: number,
  relatedPidFiles?: string[],
  recordOwnerStart = false,
): FileLockHandle | null {
  ensureDirSync(path.dirname(lockPath));

  // A tracked effect child still owns this lock even if the lock file was released after an unconfirmed cleanup.
  if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) return null;

  const createLock = (): FileLockHandle | null => {
    const fd = openSync(
      lockPath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      const payload = lockPayload(recordOwnerStart);
      writeSync(fd, payload, null, "utf-8");
    } catch (writeErr) {
      try { closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(lockPath); } catch { /* best effort */ }
      throw writeErr;
    }
    // Recheck under the lock we just created: a child fence published between the preflight and open must win.
    if (hasLiveRelatedProcess(relatedPidFiles, incompleteGraceMs)) {
      try { closeSync(fd); } catch { /* already closed */ }
      try { unlinkSync(lockPath); } catch { /* best effort */ }
      return null;
    }
    return { fd, path: lockPath };
  };

  try {
    return createLock();
  } catch (err: unknown) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err as { code: string }).code === "EEXIST"
    ) {
      // Lock file exists — check if stale
      if (isLockStale(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles)) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another process reaped it — fall through to retry
        }
        // Immediately retry a single time after reaping stale lock
        try {
          return createLock();
        } catch {
          // Another process won the race — lock is legitimately held
          return null;
        }
      }
      return null;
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
export function acquireFileLockSync(
  lockPath: string,
  opts?: FileLockOptions,
): FileLockHandle | null {
  const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
  const relatedPidFiles = opts?.relatedPidFiles;
  const recordOwnerStart = opts?.recordOwnerStart ?? false;
  const timeoutMs = opts?.timeoutMs ?? 0;
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles, recordOwnerStart);
  if (handle || timeoutMs <= 0) return handle;

  // Retry loop — try Atomics.wait (works in Workers), fall back to spin for main thread
  const deadline = Date.now() + timeoutMs;
  const sharedBuf = new SharedArrayBuffer(4);
  const sharedArr = new Int32Array(sharedBuf);

  while (Date.now() < deadline) {
    const waitMs = Math.min(retryDelayMs, deadline - Date.now());
    try {
      Atomics.wait(sharedArr, 0, 0, waitMs);
    } catch {
      // Main thread: Atomics.wait throws — brief spin instead (capped at retryDelayMs)
      const waitUntil = Date.now() + waitMs;
      while (Date.now() < waitUntil) { /* spin */ }
    }
    const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles, recordOwnerStart);
    if (retryHandle) return retryHandle;
  }

  return null;
}

/**
 * Release a previously acquired file lock (synchronous).
 */
export function releaseFileLockSync(handle: FileLockHandle): void {
  try {
    closeSync(handle.fd);
  } catch {
    /* already closed */
  }
  try {
    unlinkSync(handle.path);
  } catch {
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
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts?: FileLockOptions,
): T {
  const handle = acquireFileLockSync(lockPath, opts);
  if (!handle) {
    throw new Error(`Failed to acquire file lock: ${lockPath}`);
  }
  try {
    return fn();
  } finally {
    releaseFileLockSync(handle);
  }
}

// ============================================================================
// Asynchronous API
// ============================================================================

/**
 * Sleep for a given number of milliseconds (async).
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquire an exclusive file lock with optional retry/timeout (asynchronous).
 *
 * @param lockPath Path for the lock file
 * @param opts Lock options
 * @returns FileLockHandle on success, null if lock could not be acquired
 */
export async function acquireFileLock(
  lockPath: string,
  opts?: FileLockOptions,
): Promise<FileLockHandle | null> {
  const staleLockMs = opts?.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const incompleteGraceMs = opts?.incompleteGraceMs ?? staleLockMs;
  const relatedPidFiles = opts?.relatedPidFiles;
  const recordOwnerStart = opts?.recordOwnerStart ?? false;
  const timeoutMs = opts?.timeoutMs ?? 0;
  const retryDelayMs = opts?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

  const handle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles, recordOwnerStart);
  if (handle || timeoutMs <= 0) return handle;

  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await sleep(Math.min(retryDelayMs, deadline - Date.now()));
    const retryHandle = tryAcquireSync(lockPath, staleLockMs, incompleteGraceMs, relatedPidFiles, recordOwnerStart);
    if (retryHandle) return retryHandle;
  }

  return null;
}

/**
 * Release a previously acquired file lock (async-compatible, delegates to sync).
 */
export function releaseFileLock(handle: FileLockHandle): void {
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
export async function withFileLock<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  opts?: FileLockOptions,
): Promise<T> {
  const handle = await acquireFileLock(lockPath, opts);
  if (!handle) {
    throw new Error(`Failed to acquire file lock: ${lockPath}`);
  }
  try {
    return await fn();
  } finally {
    releaseFileLock(handle);
  }
}
