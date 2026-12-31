/* global process */
// Refreshes the memory index of a project in a detached child, so the session start and the prompt hook never wait for it.
// The child is session-start.mjs run with the refresh flag, as the semantic index build is: the bridge loads only there.
// One refresh runs per project: a lock file in the index state directory holds the child's pid. A lock whose process has
// ended, or that is older than the stale limit, is replaced.
import { spawn as nodeSpawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { memorySwitch } from './memory-switch.cjs';

export const MEMORY_REFRESH_FLAG = '--memory-refresh';

// A lock with no pid yet is still being written; it counts only for this long.
const LOCK_CLAIM_MS = 10 * 1000;
// A lock older than this is replaced even when its pid still runs, since the pid may have been reused.
const LOCK_STALE_MS = 30 * 60 * 1000;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function lockLive(lockPath) {
  let text;
  let ageMs;
  try {
    text = readFileSync(lockPath, 'utf8');
    ageMs = Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return false;
  }
  if (ageMs >= LOCK_STALE_MS) return false;
  const pid = Number.parseInt(text, 10);
  if (Number.isInteger(pid) && pid > 0) return pidAlive(pid);
  return ageMs < LOCK_CLAIM_MS;
}

function claimLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST' || lockLive(lockPath)) return false;
      try {
        unlinkSync(lockPath);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function releaseLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // The lock is already gone.
  }
}

/**
 * Starts the refresh of the memory index of the project of `directory` as a detached child and returns at once. Returns false
 * when nothing started: the memory index switch is off, the call comes from a background child, another refresh holds the lock,
 * or the child could not start. The child is `script` run with the refresh flag, the directory and the lock path; it finishes
 * through runMemoryRefresh.
 */
export function requestMemoryRefresh(directory, env = process.env, { lockPath, script, execPath = process.execPath, spawn = nodeSpawn } = {}) {
  if (!memorySwitch('index', env) || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  try {
    if (!claimLock(lockPath)) return false;
    const child = spawn(execPath, [script, MEMORY_REFRESH_FLAG, directory, lockPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, OMC_HOOK_BACKGROUND_CHILD: '1' },
    });
    // A child that fails to start reports it asynchronously; the lock is released then, so the next request may try again.
    child.on('error', () => releaseLock(lockPath));
    child.unref();
    writeFileSync(lockPath, String(child.pid));
    return true;
  } catch {
    // The refresh is best-effort and must never delay the session start or the prompt.
    releaseLock(lockPath);
    return false;
  }
}

/**
 * The body of the refresh child: rebuilds the index of the project of `directory` through the bridge, then releases the lock.
 * `bridge` is null when the bridge bundle is missing; a null root (the memory location is refused) ends the refresh before any work.
 */
export async function runMemoryRefresh({ directory, lockPath, bridge }) {
  try {
    const root = bridge ? bridge.anchoredMemoryRoot(directory) : null;
    if (root !== null) await bridge.refreshMemoryIndex(root, directory);
  } finally {
    releaseLock(lockPath);
  }
}
