/**
 * Edit claims for parallel agents (OMC_FILE_LOCKS=1).
 *
 * One record per file under <stateDir>/file-claims/<sha256(realpath)[0:32]>.json names the owner of the file: an agent
 * (agent_id of the hook input) or the main thread ("main"). A claim is live while its lease is fresh and, for an agent
 * owner, while that agent is "running" in the subagent tracking state of the owner's session. A claim of an owner that
 * is no longer live is taken over, and the takeover appends one row to file-claims/incidents.jsonl. An operator releases
 * a claim only by name, and a live owner is kept unless the release is forced.
 *
 * The protocol (owner record, wait policy, incident channel, operator recovery that never removes a live owner
 * silently) is ported from loopx docs/reference/protocols/file-lock-acquisition-v0.md (Apache-2.0). The hook and
 * its owner rules are OMC's own.
 *
 * Every write runs under withStateFileLockSync. Callers treat a lock that is not obtained as "no claim" (status
 * "unavailable"), so the hook never blocks an edit on a lock it could not take.
 */

import { createHash } from 'node:crypto';
import process from 'node:process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';

export const FILE_CLAIM_SCHEMA = 'omc.file_claim.v0';
export const FILE_LOCK_INCIDENT_TYPE = 'file_lock_incident_v0';

const MAIN = 'main';
const CLAIMS_DIR = 'file-claims';
const INCIDENTS_FILE = 'incidents.jsonl';
const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_LEASE_SEC = 600;
const DEFAULT_WAIT_MS = 2000;

export function fileLocksOn(env = process.env) {
  return env.OMC_FILE_LOCKS === '1';
}

function leaseMsOf(env) {
  const seconds = Number(env.OMC_FILE_LOCK_LEASE_SEC);
  return (Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_LEASE_SEC) * 1000;
}

function waitMsOf(env) {
  const ms = Number(env.OMC_FILE_LOCK_WAIT_MS);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_WAIT_MS;
}

/** The absolute path of a file, with symlinks resolved; a file that does not exist yet resolves through its directory. */
function realClaimPath(filePath) {
  const absolute = resolve(filePath);
  try {
    return realpathSync.native(absolute);
  } catch {
    try {
      return join(realpathSync.native(dirname(absolute)), basename(absolute));
    } catch {
      return absolute;
    }
  }
}

export function fileClaimPath(stateDir, filePath) {
  const digest = createHash('sha256').update(realClaimPath(filePath)).digest('hex').slice(0, 32);
  return join(stateDir, CLAIMS_DIR, `${digest}.json`);
}

function readClaim(recordPath) {
  try {
    const record = JSON.parse(readFileSync(recordPath, 'utf8'));
    return record && record.schema === FILE_CLAIM_SCHEMA && record.owner ? record : null;
  } catch {
    return null;
  }
}

/** The agents of a session that the subagent tracker lists as running. */
function runningAgents(stateDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return new Set();
  try {
    const state = JSON.parse(readFileSync(join(stateDir, 'sessions', sessionId, 'subagent-tracking-state.json'), 'utf8'));
    const agents = Array.isArray(state?.agents) ? state.agents : [];
    return new Set(agents.filter((a) => a?.status === 'running' && typeof a.agent_id === 'string').map((a) => a.agent_id));
  } catch {
    return new Set();
  }
}

/** A claim is live while its lease is fresh, and an agent owner also still runs. The main thread needs only the lease. */
export function fileClaimIsLive(record, { stateDir, trackerStateDir = stateDir, now = Date.now() }) {
  if (now - record.renewed_at >= record.lease_ms) return false;
  return record.owner.agent_id === MAIN || runningAgents(trackerStateDir, record.owner.session_id).has(record.owner.agent_id);
}

function sameOwner(a, b) {
  return a.agent_id === b.agent_id && a.session_id === b.session_id;
}

function withClaimLock(recordPath, waitMs, callback) {
  mkdirSync(dirname(recordPath), { recursive: true });
  const locked = withStateFileLockSync(recordPath, callback, false, 50, waitMs);
  return locked.acquired ? locked.value : undefined;
}

function writeClaim(recordPath, record) {
  atomicWriteFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`);
}

function appendIncident(stateDir, row) {
  appendFileSync(join(stateDir, CLAIMS_DIR, INCIDENTS_FILE), `${JSON.stringify({ type: FILE_LOCK_INCIDENT_TYPE, ...row })}\n`, 'utf8');
}

/**
 * Claim a file for an owner. Returns { status, record }: "claimed" (new), "renewed" (same owner), "taken_over" (the
 * previous owner was no longer live; an incident row is written), "held_by_other" (record is the live holder), or
 * "unavailable" (the record lock was not obtained within OMC_FILE_LOCK_WAIT_MS).
 */
export function claimFile({ stateDir, trackerStateDir, filePath, agentId, sessionId, tool, env = process.env, now = Date.now() }) {
  const path = realClaimPath(filePath);
  const recordPath = fileClaimPath(stateDir, path);
  const owner = { agent_id: agentId, session_id: sessionId ?? null };
  const outcome = withClaimLock(recordPath, waitMsOf(env), () => {
    const current = readClaim(recordPath);
    if (current && !sameOwner(current.owner, owner)) {
      if (fileClaimIsLive(current, { stateDir, trackerStateDir, now })) return { status: 'held_by_other', record: current };
      const record = { schema: FILE_CLAIM_SCHEMA, path, owner, tool, claimed_at: now, renewed_at: now, lease_ms: leaseMsOf(env) };
      writeClaim(recordPath, record);
      appendIncident(stateDir, {
        path,
        previous_owner: current.owner.agent_id,
        previous_session_id: current.owner.session_id,
        previous_renewed_at: current.renewed_at,
        new_owner: agentId,
        new_session_id: owner.session_id,
        at: now,
      });
      return { status: 'taken_over', record };
    }
    const record = {
      schema: FILE_CLAIM_SCHEMA,
      path,
      owner,
      tool,
      claimed_at: current ? current.claimed_at : now,
      renewed_at: now,
      lease_ms: leaseMsOf(env),
    };
    writeClaim(recordPath, record);
    return { status: current ? 'renewed' : 'claimed', record };
  });
  return outcome ?? { status: 'unavailable', record: null };
}

/** Remove every claim of one owner (agent or main thread) in one session: SubagentStop and SessionEnd. */
export function releaseOwnerClaims({ stateDir, agentId, sessionId }) {
  const dir = join(stateDir, CLAIMS_DIR);
  if (!existsSync(dir)) return 0;
  const owner = { agent_id: agentId, session_id: sessionId };
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const recordPath = join(dir, name);
    // Most records belong to other owners: they are read without the lock, and only this owner's records are locked.
    const candidate = readClaim(recordPath);
    if (!candidate || !sameOwner(candidate.owner, owner)) continue;
    removed += withClaimLock(recordPath, DEFAULT_WAIT_MS, () => {
      const current = readClaim(recordPath);
      if (!current || !sameOwner(current.owner, owner)) return 0;
      unlinkSync(recordPath);
      return 1;
    }) ?? 0;
  }
  return removed;
}

/** Undo the claim of one owner on one file, for a call that is denied after it took the claim (a later target is held). */
export function unclaimFile({ stateDir, filePath, agentId, sessionId }) {
  const recordPath = fileClaimPath(stateDir, filePath);
  const owner = { agent_id: agentId, session_id: sessionId ?? null };
  withClaimLock(recordPath, DEFAULT_WAIT_MS, () => {
    const current = readClaim(recordPath);
    if (current && sameOwner(current.owner, owner)) unlinkSync(recordPath);
  });
}

/**
 * Operator release by path. A live owner is refused unless `force` is set; the record is removed only here, never taken
 * over silently. Returns { status: "released" | "refused" | "absent" | "unavailable", record }.
 */
export function releaseFileClaim({ stateDir, trackerStateDir, filePath, force = false, env = process.env, now = Date.now() }) {
  const recordPath = fileClaimPath(stateDir, filePath);
  const outcome = withClaimLock(recordPath, waitMsOf(env), () => {
    const current = readClaim(recordPath);
    if (!current) return { status: 'absent', record: null };
    if (!force && fileClaimIsLive(current, { stateDir, trackerStateDir, now })) return { status: 'refused', record: current };
    unlinkSync(recordPath);
    return { status: 'released', record: current };
  });
  return outcome ?? { status: 'unavailable', record: null };
}

/** Every readable claim record, with `live` set from fileClaimIsLive. */
export function listFileClaims({ stateDir, trackerStateDir, now = Date.now() }) {
  const dir = join(stateDir, CLAIMS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readClaim(join(dir, name)))
    .filter((record) => record !== null)
    .map((record) => ({ ...record, live: fileClaimIsLive(record, { stateDir, trackerStateDir, now }) }));
}
