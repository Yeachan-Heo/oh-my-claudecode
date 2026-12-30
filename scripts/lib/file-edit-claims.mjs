/**
 * Edit claims for parallel agents (OMC_FILE_LOCKS=1).
 *
 * One record per file under <stateDir>/file-claims/<sha256(realpath)[0:32]>.json names the owner of the file: an agent
 * (agent_id of the hook input) in a session, or the main thread ("main"). The state dir is the one of the worktree the hook runs in,
 * so linked worktrees do not share records: a file held in another worktree gives no warning. A claim is live while its lease is fresh and its host session
 * still runs (the host is resolveHostPid: the process that started the hook). A claim of a dead session is not live, and
 * it is taken over without a warning. The SubagentStop and SessionEnd hooks remove the claims of their owner; an agent that
 * stops without SubagentStop keeps its claim until the lease ends. A takeover appends one row to file-claims/incidents.jsonl.
 * An operator releases a claim only by name, and a live owner is kept unless the release is forced.
 *
 * A claim never blocks an edit. An owner that asks for a file a live owner holds is warned once (fileClaimWarning), and the
 * edit goes on.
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
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, withStateFileLockSync } from './atomic-write.mjs';
import { resolveHostPid } from './session-owner.mjs';

export const FILE_CLAIM_SCHEMA = 'omc.file_claim.v0';
export const FILE_LOCK_INCIDENT_TYPE = 'file_lock_incident_v0';

const CLAIMS_DIR = 'file-claims';
const INCIDENTS_FILE = 'incidents.jsonl';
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

/** The branch checked out at `directory`, read from the git files: no git process runs per call. Null when detached or outside a repository. */
export function checkedOutBranch(directory) {
  let current = resolve(directory);
  for (;;) {
    try {
      const entry = join(current, '.git');
      let gitDir = entry;
      if (statSync(entry).isFile()) {
        const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(entry, 'utf8'))?.[1]?.trim();
        if (!pointer) return null;
        gitDir = resolve(current, pointer);
      }
      return /^ref:\s*refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, 'HEAD'), 'utf8'))?.[1]?.trim() ?? null;
    } catch {
      // No .git entry or no HEAD here: the parent directory is the next place to look.
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** A record without a host PID keeps the lease alone; a host that no longer runs holds nothing. */
function hostAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * A claim is live while its lease is fresh and its host session runs. The agent's running state in the subagent tracker does
 * not count: an agent that stops without its SubagentStop keeps its claim until the lease ends.
 */
export function fileClaimIsLive(record, now = Date.now()) {
  return now - record.renewed_at < record.lease_ms && hostAlive(record.host_pid);
}

/** The claim time as ISO text; a time that does not parse (a damaged record) reads as "an unknown time". */
export function claimTime(value) {
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? 'an unknown time' : at.toISOString();
}

/** The one line that names the holder of a file: its agent or the main thread, its session, its branch and the time of the claim. */
export function fileClaimWarning(filePath, holder) {
  const who = holder.owner.agent_id === 'main' ? 'the main thread' : `agent ${holder.owner.agent_id}`;
  const session = holder.owner.session_id || 'unknown';
  const branch = holder.branch ? `on branch ${holder.branch}` : 'with no branch';
  return `[FILE LOCK] "${filePath.slice(0, 300)}" is also being edited by ${who} in session ${session} ${branch} since ${claimTime(holder.claimed_at)}. This is a warning only: the edit goes on.`;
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
 * Claim a file for an owner. Returns { status, record, warn }: "claimed" (new), "renewed" (same owner), "taken_over" (the
 * previous owner was no longer live; an incident row is written), "held_by_other" (record is the live holder; warn is true
 * only the first time this owner asks for the file, so each owner is warned once), or "unavailable" (the record lock was
 * not obtained within OMC_FILE_LOCK_WAIT_MS).
 */
export function claimFile({ stateDir, filePath, agentId, sessionId, tool, branch = null, env = process.env, now = Date.now() }) {
  const path = realClaimPath(filePath);
  const recordPath = fileClaimPath(stateDir, path);
  const owner = { agent_id: agentId, session_id: sessionId ?? null };
  const hostPid = resolveHostPid(env);
  const outcome = withClaimLock(recordPath, waitMsOf(env), () => {
    const current = readClaim(recordPath);
    if (current && !sameOwner(current.owner, owner)) {
      if (fileClaimIsLive(current, now)) {
        const key = `${owner.session_id}|${owner.agent_id}`;
        const warned = current.warned ?? [];
        if (warned.includes(key)) return { status: 'held_by_other', record: current, warn: false };
        return { status: 'held_by_other', record: current, warn: true, warnKey: key };
      }
      const record = { schema: FILE_CLAIM_SCHEMA, path, owner, tool, branch, host_pid: hostPid, warned: [], claimed_at: now, renewed_at: now, lease_ms: leaseMsOf(env) };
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
      branch,
      host_pid: hostPid,
      warned: current ? current.warned ?? [] : [],
      claimed_at: current ? current.claimed_at : now,
      renewed_at: now,
      lease_ms: leaseMsOf(env),
    };
    writeClaim(recordPath, record);
    return { status: current ? 'renewed' : 'claimed', record };
  });
  return outcome ?? { status: 'unavailable', record: null };
}

/**
 * Records that the warning named by `warnKey` was emitted for `holder`, so this owner gets no second warning for that claim.
 * The hook calls it only after the warning is in its output: a call that the hook stops earlier is warned again.
 */
export function markFileClaimWarned({ stateDir, holder, warnKey, env = process.env, now = Date.now() }) {
  const recordPath = fileClaimPath(stateDir, holder.path);
  withClaimLock(recordPath, waitMsOf(env), () => {
    const current = readClaim(recordPath);
    if (!current || current.claimed_at !== holder.claimed_at || !sameOwner(current.owner, holder.owner)) return;
    if (!fileClaimIsLive(current, now)) return;
    const warned = current.warned ?? [];
    if (warned.includes(warnKey)) return;
    writeClaim(recordPath, { ...current, warned: [...warned, warnKey] });
  });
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

/**
 * Operator release by path. A live owner is refused unless `force` is set; the record is removed only here, never taken
 * over silently. Returns { status: "released" | "refused" | "absent" | "unavailable", record }.
 */
export function releaseFileClaim({ stateDir, filePath, force = false, env = process.env, now = Date.now() }) {
  const recordPath = fileClaimPath(stateDir, filePath);
  const outcome = withClaimLock(recordPath, waitMsOf(env), () => {
    const current = readClaim(recordPath);
    if (!current) return { status: 'absent', record: null };
    if (!force && fileClaimIsLive(current, now)) return { status: 'refused', record: current };
    unlinkSync(recordPath);
    return { status: 'released', record: current };
  });
  return outcome ?? { status: 'unavailable', record: null };
}

/** Every readable claim record, with `live` set from fileClaimIsLive. */
export function listFileClaims({ stateDir, now = Date.now() }) {
  const dir = join(stateDir, CLAIMS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readClaim(join(dir, name)))
    .filter((record) => record !== null)
    .map((record) => ({ ...record, live: fileClaimIsLive(record, now) }));
}
