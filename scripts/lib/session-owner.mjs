/* global process */
/**
 * One writer per session (ESM). The owner file under the global state root names the host PID that
 * may write prompts of a session_id. A second live host process that claims the same session is
 * "foreign"; a dead owner, or an owner PID whose start identity changed, is taken over.
 *
 * Owner files live in a global directory on purpose: a host resumes a session by id from another
 * project or worktree, so the owner must be found from any working directory.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { identity } from './cache-occupancy.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { hostProcess, processInfo, windowsChainLookup } from './session-recover.mjs';

/**
 * Limit of one identity probe of a foreign owner, in milliseconds. A hook must not wait longer for it. On Windows the identity
 * is read through PowerShell, whose cold start often takes longer than 500 ms, so the limit is larger there.
 */
export function sessionOwnerProbeMs(platform = process.platform) {
  return platform === 'win32' ? 3000 : 500;
}

export const SESSION_OWNER_PROBE_MS = sessionOwnerProbeMs();

const SAFE_SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const MODES = new Set(['observe', 'enforce']);

/** The pid of the claude host among the ancestors of this process, or null. Set once the search succeeds: the ancestors do not change. */
let ancestorHost;

/**
 * The claude host among the ancestors of this process. On Windows the chain is one bounded PowerShell call; elsewhere each ancestor
 * is one `ps` call. Null when there is no host; null too when the chain cannot be read, and that result is not remembered.
 */
function ancestorHostPid() {
  if (ancestorHost !== undefined) return ancestorHost;
  try {
    const lookup = process.platform === 'win32' ? windowsChainLookup(process.ppid, SESSION_OWNER_PROBE_MS) : processInfo;
    ancestorHost = hostProcess(process.ppid, lookup)?.pid ?? null;
    return ancestorHost;
  } catch {
    return null;
  }
}

/**
 * The host PID that owns the session: the claude host among the ancestors of this process. A valid OMC_SESSION_OWNER_PID (the
 * session-lifetime host the runner passes down) is used when no host is found, and it is a configured pid even when the chain is
 * unreadable. Otherwise this process's parent. On Windows an inherited pid wins without reading the chain: each PowerShell call is too
 * slow for every hook, so the chain is read only when no pid is set.
 */
export function resolveHostPid(env = process.env) {
  const configured = Number(env.OMC_SESSION_OWNER_PID);
  const inherited = Number.isSafeInteger(configured) && configured > 1 ? configured : null;
  if (process.platform === 'win32' && inherited !== null) return inherited;
  return ancestorHostPid() ?? inherited ?? process.ppid;
}

/** The switch OMC_SESSION_OWNERSHIP: 'off' (default), 'observe' or 'enforce'. Team workers never check ownership. */
export function ownershipMode(env = process.env) {
  if (env.OMC_TEAM_WORKER) return 'off';
  const value = String(env.OMC_SESSION_OWNERSHIP ?? '').trim().toLowerCase();
  return MODES.has(value) ? value : 'off';
}

function ownerPath(sessionId) {
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID.test(sessionId)) return null;
  return getGlobalOmcStatePath('session-owners', `${sessionId}.json`);
}

function readOwnerRecord(path) {
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    return Number.isSafeInteger(record?.pid) && record.pid > 0 ? record : null;
  } catch {
    return null;
  }
}

function writeOwnerRecord(path, pid, pidStartedAt) {
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, `${JSON.stringify({ pid, pidStartedAt, claimedAt: new Date().toISOString() }, null, 2)}\n`);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/** 'live' (same process), 'dead' or 'reused' (the PID now has another start identity) take over; 'unknown' blocks. */
function ownerLiveness(owner, probe) {
  if (!processExists(owner.pid)) return 'dead';
  let start = null;
  try {
    start = probe(owner.pid, SESSION_OWNER_PROBE_MS);
  } catch {
    start = null;
  }
  if (!start) return 'unknown';
  return start === owner.pidStartedAt ? 'live' : 'reused';
}

/**
 * Claims the session for `pid`. Returns 'claimed' (the file now names `pid`), 'held' (a live owner with the
 * same start identity keeps it), 'unknown' (the owner could not be probed, or the lock was not taken) or
 * 'invalid' (unsafe session id). Nothing is written unless the result is 'claimed'.
 */
export function claimSession(sessionId, pid, startIdentity, options = {}) {
  const path = ownerPath(sessionId);
  if (!path) return 'invalid';
  if (!startIdentity) return 'unknown';
  const probe = options.probe ?? identity;
  mkdirSync(dirname(path), { recursive: true });
  const locked = withStateFileLockSync(path, () => {
    const owner = readOwnerRecord(path);
    if (owner && owner.pid !== pid) {
      const state = ownerLiveness(owner, probe);
      if (state === 'live') return 'held';
      if (state === 'unknown') return 'unknown';
    }
    writeOwnerRecord(path, pid, startIdentity);
    return 'claimed';
  }, true);
  return locked.acquired ? locked.value : 'unknown';
}

/**
 * Checks the session for the host `pid` and claims it when the owner is gone. Returns 'own' (this host owns the
 * session, or took it over), 'foreign' (a live other host owns it), 'unknown' (the owner could not be probed) or
 * 'invalid'. The hot path reads the file only; it probes nothing when `pid` is the recorded owner.
 */
export function checkOwner(sessionId, pid, options = {}) {
  const path = ownerPath(sessionId);
  if (!path) return 'invalid';
  if (readOwnerRecord(path)?.pid === pid) return 'own';
  // The host's own identity is probed under the same limit as the owner's: the hook must not wait longer for it.
  const result = claimSession(sessionId, pid, (options.probe ?? identity)(pid, SESSION_OWNER_PROBE_MS), options);
  if (result === 'claimed') return 'own';
  if (result === 'held') return 'foreign';
  return 'unknown';
}

/** Removes the owner file when it names `pid`. Returns true when a file was removed. No probe, so it fits the SessionEnd budget. */
export function releaseSession(sessionId, pid) {
  const path = ownerPath(sessionId);
  if (!path || !existsSync(path)) return false;
  const locked = withStateFileLockSync(path, () => {
    if (readOwnerRecord(path)?.pid !== pid) return false;
    unlinkSync(path);
    return true;
  }, true);
  return locked.acquired && locked.value === true;
}
