/* global Buffer, clearTimeout, process, setTimeout */
/**
 * Herdr status bridge: reports OMC lifecycle to the Herdr pane that hosts the
 * session, so the Herdr sidebar shows working, blocked or idle as OMC knows it.
 *
 * Ported from oh-my-codex (MIT, src/adapt/herdr: semantic.ts for the event
 * mapping, seq-store.ts for the durable sequence, transport.ts for the
 * trust-pinned CLI and the NDJSON socket). Inside a Herdr pane only, and only
 * with OMC_HERDR_BRIDGE=1; anywhere else every entry point returns at once.
 */

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { acquireStateFileLockSync, processStartIdentity, releaseStateFileLockSync, withStateFileLockSync } from './state-lock.mjs';
import { resolveOmcStateRoot, resolveSessionStatePathsForHook } from './state-root.mjs';

export const HERDR_BRIDGE_SOURCE = 'omc:runtime';
export const HERDR_BRIDGE_AGENT = 'claude';

const CLI_TIMEOUT_MS = 5000;
// The seq lock is taken synchronously, before the report's first await: a few short retries, a 50 ms probe of a dead owner, and at most
// 100 ms overall. When the lock is not taken, no report is sent: a clock value issued without the lock can equal another process's value
// in the same millisecond, and Herdr drops the later report. A standalone report (herdr-report.mjs) waits up to 500 ms for the seq lock and each transport call uses
// STANDALONE_TRANSPORT_TIMEOUT_MS. Its hook registration allows 5 s: the worst case is the seq lock, the authority claim, the socket and the
// CLI calls and the authority restore, 500 + 500 + 2 * 1000 + 500 = 3500 ms.
const HOOK_SEQ_LOCK = { attempts: 3, busyTimeoutMs: 20, processProbeTimeoutMs: 50, overallTimeoutMs: 100 };
const STANDALONE_SEQ_LOCK = { overallTimeoutMs: 500 };
export const STANDALONE_TRANSPORT_TIMEOUT_MS = 1000;
export const MAX_MESSAGE_LEN = 120;
// A state file that has not been written for this long no longer counts as an active workflow (persistent-mode reads it the same way).
const LEGACY_STATE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
// A team's status whose reason matches this counts as blocked on the user. This is free text: no worker field marks user blocks yet.
const USER_BLOCK_REASON = /(user|input|approval|permission|decision|confirm)/i;
const ABS_PATH_PATTERN = /(?:\/[^\s:]+){2,}|[a-zA-Z]:\\[^\s]+/g;
// Hooks wait for the bridge at most this long; the report may still finish after the hook moves on.
const HOOK_BUDGET_MS = 250;
const SEQ_LOCK_BUSY_REASON = 'seq lock busy: no report sent';
const AUTHORITY_LOCK_BUSY_REASON = 'authority lock busy: no report sent';
const PANE_ID_PATTERN = /^w[0-9a-z]+:p[0-9a-z]+$/i;
// Bounds the start-identity probe of an owner process. A probe that cannot answer in time (a cold PowerShell on Windows) keeps the pid-only check.
const OWNER_START_PROBE_MS = 300;
// Windows: the start probe runs PowerShell, which does not answer within the probe bound; the pid-only check applies there.
function ownerStartProbe(pid) {
  return process.platform === 'win32' ? null : processStartIdentity(pid, OWNER_START_PROBE_MS);
}
const BLOCKING_NOTIFICATIONS = new Set([
  'permission_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
]);

/** True inside a Herdr pane: HERDR_ENV=1 and a well-formed pane id. Does not look at the switch. */
export function herdrInPane(env = process.env) {
  return env.HERDR_ENV === '1' && PANE_ID_PATTERN.test(env.HERDR_PANE_ID ?? '');
}

/** Gate: OMC_HERDR_BRIDGE=1, inside a Herdr pane, with a well-formed pane id. */
export function herdrBridgeEnabled(env = process.env) {
  return env.OMC_HERDR_BRIDGE === '1' && herdrInPane(env);
}

/**
 * A session nested in another one (for example `claude -p` run by OMC itself) inherits the pane variables of its parent and must not
 * move the parent's pane. CLAUDE_CODE_ENTRYPOINT names the entry point of the session: unset or `cli` is the interactive terminal session;
 * any other value is non-interactive. A nested session can inherit `cli` from its parent, so reportHerdrLifecycle also skips a session
 * whose pane record names another live session.
 */
export function isNestedNonInteractive(env = process.env) {
  const entrypoint = typeof env.CLAUDE_CODE_ENTRYPOINT === 'string' ? env.CLAUDE_CODE_ENTRYPOINT.trim() : '';
  return entrypoint !== '' && entrypoint !== 'cli';
}

/** A transport the bridge can reach: the socket, or a trust-pinned binary. */
function hasTransport(env) {
  return Boolean(socketPathFrom(env)) || resolveTrustedHerdrBin(env.HERDR_BIN_PATH) !== null;
}

function payloadOf(input) {
  return input && typeof input === 'object' ? input : {};
}

function cwdOf(payload) {
  return typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
}

/** Herdr semantic state for one OMC hook event. Unmapped events are `unknown`. */
export function mapLifecycleState(event, input = {}) {
  switch (event) {
    case 'SessionStart':
      // startup, resume and clear leave the session waiting for its first prompt; only a compaction runs mid-turn.
      return { state: input.source === 'compact' ? 'working' : 'idle' };
    case 'UserPromptSubmit':
    case 'PostToolUse':
      return { state: 'working' };
    case 'PermissionRequest':
      return { state: 'blocked' };
    case 'Notification':
      if (BLOCKING_NOTIFICATIONS.has(input.notification_type)) return { state: 'blocked' };
      if (input.notification_type === 'idle_prompt') return { state: 'idle' };
      return { state: 'unknown' };
    case 'Stop':
      return { state: input.blocking === true ? 'working' : 'idle' };
    case 'SessionEnd':
      return { state: 'idle' };
    default:
      return { state: 'unknown' };
  }
}

/** Trust-pin the Herdr binary: only an absolute path to an existing regular file. Never a PATH lookup. */
export function resolveTrustedHerdrBin(binPath) {
  const candidate = typeof binPath === 'string' ? binPath.trim() : '';
  if (candidate.length === 0 || !isAbsolute(candidate)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** The persisted seq file for a source, under <state root>/adapters/herdr/seq/. */
export function herdrSeqPath(stateRoot, source = HERDR_BRIDGE_SOURCE) {
  const stem = source.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80) || 'unknown-source';
  return join(stateRoot, 'adapters', 'herdr', 'seq', `${stem}.json`);
}

function readSeq(path) {
  try {
    const seq = JSON.parse(readFileSync(path, 'utf8')).seq;
    return Number.isSafeInteger(seq) && seq >= 0 ? seq : 0;
  } catch {
    return 0;
  }
}

/**
 * Next sequence number for a source, strictly increasing across concurrent hook
 * processes and restarts. Herdr ignores a report whose seq is not above the last
 * accepted one, so an in-memory counter would reset on every short-lived hook
 * process. Every value is timestamp-scale and is persisted under the lock. Returns
 * null when the lock is not taken: no value is issued without it.
 */
export function nextSeq(stateRoot, source = HERDR_BRIDGE_SOURCE, lock = STANDALONE_SEQ_LOCK) {
  const path = herdrSeqPath(stateRoot, source);
  mkdirSync(dirname(path), { recursive: true });
  let persisted = null;
  withStateFileLockSync(
    path,
    () => {
      persisted = Math.max(readSeq(path) + 1, Date.now());
      atomicWriteFileSync(path, `${JSON.stringify({ seq: persisted, updated_at: new Date().toISOString() })}\n`);
    },
    false,
    lock.attempts,
    lock.busyTimeoutMs,
    lock.processProbeTimeoutMs,
    lock.overallTimeoutMs,
  );
  return persisted;
}

/**
 * Bound free text before it leaves the process: whitespace collapsed, secrets masked,
 * absolute paths replaced, length capped. Returns undefined when nothing is left.
 */
export function sanitizeMessage(message) {
  if (typeof message !== 'string') return undefined;
  let out = message.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  if (out.length === 0) return undefined;
  out = maskSecrets(out).replace(ABS_PATH_PATTERN, '[path]');
  if (out.length > MAX_MESSAGE_LEN) out = `${out.slice(0, MAX_MESSAGE_LEN - 1)}…`;
  return out;
}

function reportArgs({ paneId, state, seq, message }) {
  const args = [
    'pane', 'report-agent', paneId,
    '--source', HERDR_BRIDGE_SOURCE,
    '--agent', HERDR_BRIDGE_AGENT,
    '--state', state,
    '--seq', String(seq),
  ];
  if (message !== undefined) args.push('--message', message);
  return args;
}

function runCli(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(bin, args, { timeout: timeoutMs, windowsHide: true }, (error) => {
        resolve(error
          ? { ok: false, detail: 'herdr report-agent failed', error: error.message }
          : { ok: true, detail: 'herdr report-agent ok' });
      });
    } catch (error) {
      resolve({ ok: false, detail: 'herdr report-agent failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
}

const SOCKET_MAX_FRAME_BYTES = 256 * 1024;
let socketRequestCounter = 0;

/** The HERDR_SOCKET_PATH transport, when it names an absolute path. */
function socketPathFrom(env) {
  const candidate = typeof env.HERDR_SOCKET_PATH === 'string' ? env.HERDR_SOCKET_PATH.trim() : '';
  return candidate.length > 0 && isAbsolute(candidate) ? candidate : null;
}

/**
 * One NDJSON request on the Herdr socket. Resolves with the reply whose id matches
 * the request (or the first object without an id); rejects on a socket error, a
 * close before the reply, a timeout, or a reply larger than the frame limit.
 */
function socketExchange(socketPath, request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let settled = false;
    let buffer = '';
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (error) reject(error);
      else resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(new Error('herdr socket timeout')));
    socket.on('error', (error) => finish(error));
    socket.on('close', () => finish(new Error('herdr socket closed before reply')));
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`, (error) => {
        if (error) finish(error);
      });
    });
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > SOCKET_MAX_FRAME_BYTES) {
        finish(new Error('herdr response exceeded max frame bytes'));
        return;
      }
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          let parsed = null;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = null;
          }
          if (parsed && (parsed.id === undefined || parsed.id === request.id)) {
            finish(null, parsed);
            return;
          }
        }
        newline = buffer.indexOf('\n');
      }
    });
  });
}

/** Send one method on the socket. Success only on Herdr's matching reply, never on bytes flushed. */
async function sendSocket(socketPath, method, params, timeoutMs) {
  socketRequestCounter += 1;
  const request = { id: `omc-${method}-${process.pid}-${socketRequestCounter}`, method, params };
  try {
    const response = await socketExchange(socketPath, request, timeoutMs);
    if (response.error !== undefined) {
      const message = typeof response.error === 'string'
        ? response.error
        : (response.error.message ?? response.error.code ?? 'herdr error');
      return { ok: false, detail: `${method} rejected`, error: message };
    }
    return { ok: true, detail: `${method} accepted` };
  } catch (error) {
    return { ok: false, detail: `${method} failed`, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Deliver one request: the socket first, then the trust-pinned CLI when the
 * socket is absent or refuses the request.
 */
async function deliver(env, { method, params, cliArgs }, timeoutMs) {
  const socketPath = socketPathFrom(env);
  let socketResult = null;
  if (socketPath) {
    socketResult = await sendSocket(socketPath, method, params, timeoutMs);
    if (socketResult.ok) return socketResult;
  }
  const bin = resolveTrustedHerdrBin(env.HERDR_BIN_PATH);
  if (bin) return runCli(bin, cliArgs, timeoutMs);
  return socketResult ?? { ok: false, detail: 'no herdr transport', error: 'no socket or trust-pinned binary' };
}

const WORKFLOW_MODES = ['ralph', 'autopilot', 'team', 'ultragoal'];
// SessionEnd reasons after which a new session continues in the same pane (Claude Code ends the session and starts one).
const SUCCESSOR_REASONS = new Set(['clear', 'resume']);

function stateFileActive(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))?.active === true;
  } catch {
    // an unreadable state file counts as inactive
    return false;
  }
}

/**
 * The paths of one mode's state file, from the canonical session-state resolver: it validates the session id and picks the
 * session-scoped file or its legacy fallback. The bridge passes the state root it already resolved as the canonical root.
 */
async function modeStatePaths(stateRoot, cwd, sessionId, mode) {
  return resolveSessionStatePathsForHook(cwd, mode, sessionId, { omcRoot: stateRoot });
}

/**
 * True when `<mode>-state.json` is active. The session-scoped file is used when present. The legacy file is not scoped to a
 * session, so it counts only while it is fresh: a run killed mid-workflow must not keep the pane busy for every later session.
 */
async function modeActive(stateRoot, cwd, sessionId, mode) {
  let paths;
  try {
    paths = await modeStatePaths(stateRoot, cwd, sessionId, mode);
  } catch {
    // The canonical resolver rejects a malformed session id; such a session owns no readable state.
    return false;
  }
  if (paths.readPath !== paths.legacyPath) return stateFileActive(paths.readPath);
  if (!existsSync(paths.legacyPath)) return false;
  if (Date.now() - statSync(paths.legacyPath).mtimeMs > LEGACY_STATE_MAX_AGE_MS) return false;
  return stateFileActive(paths.legacyPath);
}

/**
 * True while an OMC workflow that outlives one Stop is active. The release of the
 * pane waits for those, as the state files budget-guard reads describe them.
 */
async function workflowActive(stateRoot, cwd, sessionId) {
  for (const mode of WORKFLOW_MODES) {
    if (await modeActive(stateRoot, cwd, sessionId, mode)) return true;
  }
  return false;
}

function authorityDir(stateRoot) {
  return join(stateRoot, 'adapters', 'herdr', 'authority');
}

/**
 * The authority record of one pane. One file per pane: sessions in different panes of one state root never rewrite each other's record.
 */
export function herdrAuthorityPath(stateRoot, paneId) {
  return join(authorityDir(stateRoot), `${String(paneId).replace(/[^A-Za-z0-9._-]+/g, '-')}.json`);
}

/** The authority records under a state root (one per pane), each with its file path. Unreadable files are left out. */
function authorityFiles(stateRoot) {
  const dirPath = authorityDir(stateRoot);
  let names;
  try {
    names = readdirSync(dirPath).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const path = join(dirPath, name);
    const record = readJson(path);
    return record && typeof record === 'object' ? [{ path, record }] : [];
  });
}

/** The authority records of a state root, one per pane. */
export function readAuthorities(stateRoot) {
  return authorityFiles(stateRoot).map((file) => file.record);
}

/**
 * The Claude Code process that hosts the session: OMC_SESSION_OWNER_PID, which run.cjs sets for every hook it starts, else the parent
 * process. A hook run as a child of run.cjs has run.cjs as its parent, and run.cjs exits soon after.
 */
function sessionOwnerPid(env) {
  const configured = Number(env.OMC_SESSION_OWNER_PID);
  return Number.isSafeInteger(configured) && configured > 1 ? configured : process.ppid;
}

function acquireAuthorityLock(stateRoot, paneId, lock) {
  return acquireStateFileLockSync(
    herdrAuthorityPath(stateRoot, paneId),
    lock.attempts,
    false,
    false,
    lock.busyTimeoutMs,
    lock.processProbeTimeoutMs,
    lock.overallTimeoutMs,
  );
}

/**
 * Record that this OMC session owns the pane, before its report is sent. A crash of the owner is what the record lets the
 * next SessionStart see. The record carries the report sequence: an earlier report that claims after a newer one must not
 * replace its claim. Returns the previous record so a failed report can restore it; `acquired` is false when the pane's
 * authority lock is not taken.
 */
function claimPaneAuthority(stateRoot, { paneId, sessionId, ownerPid, seq, lock }) {
  const held = acquireAuthorityLock(stateRoot, paneId, lock);
  if (!held) return { acquired: false };
  try {
    const path = herdrAuthorityPath(stateRoot, paneId);
    let raw = null;
    try {
      raw = readFileSync(path, 'utf8');
    } catch {
      raw = null;
    }
    const existing = readJson(path);
    if (Number.isFinite(existing?.seq) && existing.seq > seq) return { acquired: true, claimed: false, raw };
    const now = new Date().toISOString();
    const ownerStart = ownerStartProbe(ownerPid);
    mkdirSync(dirname(path), { recursive: true });
    atomicWriteFileSync(path, `${JSON.stringify({
      pane_id: paneId,
      source: HERDR_BRIDGE_SOURCE,
      owner_pid: ownerPid,
      owner_start: ownerStart && ownerStart !== 'absent' ? ownerStart : null,
      session_id: sessionId ?? existing?.session_id,
      seq,
      acquired_at: existing?.acquired_at ?? now,
      updated_at: now,
    }, null, 2)}\n`);
    return { acquired: true, claimed: true, raw };
  } finally {
    releaseStateFileLockSync(held);
  }
}

/** Restore the authority record a failed report replaced. A newer claim is left in place. */
function restorePaneAuthority(stateRoot, { paneId, seq, claim, lock }) {
  if (!claim.claimed) return true;
  const held = acquireAuthorityLock(stateRoot, paneId, lock);
  if (!held) return false;
  try {
    const path = herdrAuthorityPath(stateRoot, paneId);
    const current = readJson(path);
    if (current?.seq !== seq) return true;
    if (claim.raw === null) rmSync(path, { force: true });
    else atomicWriteFileSync(path, claim.raw);
    return true;
  } finally {
    releaseStateFileLockSync(held);
  }
}

/** Remove the pane's record when this session wrote it. A session never removes the record of another session. */
function clearAuthority(stateRoot, paneId, sessionId) {
  const path = herdrAuthorityPath(stateRoot, paneId);
  const record = readJson(path);
  if (record && record.session_id === sessionId) rmSync(path, { force: true });
}

/** True when the pane's authority record names a different session. No record or no session id is not a mismatch. */
function paneOwnedByAnotherSession(stateRoot, paneId, sessionId) {
  if (!sessionId) return false;
  const record = readJson(herdrAuthorityPath(stateRoot, paneId));
  return typeof record?.session_id === 'string' && record.session_id !== sessionId;
}

/**
 * True when the pane's authority record names another session whose owner process is alive and is not this session's owner. A nested
 * `claude -p` can inherit CLAUDE_CODE_ENTRYPOINT=cli, so this record is the second signal that a session is nested. A /clear or /resume
 * keeps the owner process, so the successor session is not treated as nested.
 */
function paneOwnedByLiveOtherSession(stateRoot, paneId, sessionId, ownerPid) {
  if (!sessionId) return false;
  const record = readJson(herdrAuthorityPath(stateRoot, paneId));
  if (typeof record?.session_id !== 'string' || record.session_id === sessionId) return false;
  if (record.owner_pid === ownerPid) return false;
  return recordOwnerAlive(record);
}

/**
 * True when the record's owner process is alive. The record names the owner by pid and the start identity taken when the record was
 * written: a pid reused by another process has another start identity, so the owner is gone. Without a recorded identity, or when the
 * probe cannot tell, the pid decides.
 */
function recordOwnerAlive(record) {
  if (!ownerAlive(record.owner_pid)) return false;
  if (typeof record.owner_start !== 'string') return true;
  const current = ownerStartProbe(record.owner_pid);
  if (current === 'absent') return false;
  return current === null || current === record.owner_start;
}

function ownerAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else
    return error?.code === 'EPERM';
  }
}

/** Clear every authority record whose owner process is gone (a crash left it behind). True when one was cleared. */
export function reconcileStaleAuthority(stateRoot) {
  let cleared = false;
  for (const { path, record } of authorityFiles(stateRoot)) {
    if (recordOwnerAlive(record)) continue;
    rmSync(path, { force: true });
    cleared = true;
  }
  return cleared;
}

/** WorkerStatus.state (src/team/types.ts) in the rollup vocabulary. A draining worker still does work. */
function workerRollupState(state) {
  switch (state) {
    case 'draining':
      return 'working';
    case 'idle':
    case 'working':
    case 'blocked':
    case 'done':
    case 'failed':
      return state;
    default:
      return 'unknown';
  }
}

/**
 * Roll team workers into one pane state, by precedence: blocked while a worker
 * waits on the user (a worker blocked on the system alone does not count), else
 * working while any worker is active, else idle.
 */
export function rollupTeamState({ workers = [] }) {
  let working = 0;
  let blockedOnUser = 0;
  for (const worker of workers) {
    if (worker.state === 'working') working += 1;
    else if (worker.state === 'blocked' && worker.blockedOnUser !== false) blockedOnUser += 1;
  }
  if (blockedOnUser > 0) return { state: 'blocked', reason: `${blockedOnUser} worker blocked on user action.` };
  if (working > 0) return { state: 'working', reason: `${working} worker active.` };
  return { state: 'idle', reason: 'No active or user-blocked workers.' };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function subdirectories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The workers a team currently lists. The manifest is the config projection; a legacy manifest without a worker list falls
 * back to the config file. Null means neither lists workers, so every status directory counts.
 */
function currentWorkerNames(teamDir, manifest) {
  const namesFrom = (record) => {
    if (!Array.isArray(record?.workers)) return null;
    return new Set(record.workers.map((worker) => worker?.name).filter((name) => typeof name === 'string'));
  };
  return namesFrom(manifest) ?? namesFrom(readJson(join(teamDir, 'config.json')));
}

/**
 * The task records the team runtime writes: state/team/<team>/tasks/<id>.json, each with its status and optional retry metadata. A record
 * that cannot be read counts as an open task.
 */
function readTeamTasks(teamDir) {
  const tasksDir = join(teamDir, 'tasks');
  let names;
  try {
    names = readdirSync(tasksDir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names.map((name) => {
    const task = readJson(join(tasksDir, name));
    return task && typeof task === 'object' ? task : { status: 'pending' };
  });
}

/**
 * A team is over when its tasks are settled: none pending, blocked or in progress, and no failed task with retries left. A team with no
 * task records yet is not over. The runtime's own phase (inferPhase in src/team/phase-controller.ts) is not stored on disk, so the rule
 * is derived here from the same task records and the same retry defaults (retryCount 0, maxRetries 3 outside strict mode): outside strict mode a failed task without retry metadata
 * still has retries left. With OMC_TEAM_PHASE_STRICT_FAILURES=1 the rule follows the strict rules of phase-controller: only a task with
 * status failed can have retries left, so a permanentlyFailed task never keeps the team open.
 */
function teamIsOver(tasks, strict) {
  if (tasks.length === 0) return false;
  for (const task of tasks) {
    if (task.status === 'pending' || task.status === 'blocked' || task.status === 'in_progress') return false;
    const meta = task.metadata ?? {};
    const failed = task.status === 'failed' || (!strict && task.status === 'completed' && meta.permanentlyFailed === true);
    // Strict phase-controller metadata takes retryCount and maxRetries only when each is a finite number, else 0, so a failed task without
    // valid retry data has none left.
    const retryCount = strict && !Number.isFinite(meta.retryCount) ? 0 : (meta.retryCount ?? 0);
    const maxRetries = strict ? (Number.isFinite(meta.maxRetries) ? meta.maxRetries : 0) : (meta.maxRetries ?? 3);
    const retriesLeft = retryCount < maxRetries;
    if (failed && retriesLeft) return false;
  }
  return true;
}

/**
 * The worker statuses of the teams this session leads: state/team/<team>/workers/<worker>/status.json. A team is read only when its
 * manifest names this session as leader and its tasks are not all over (teamIsOver). Only workers the team
 * still lists count, so a scale-down leaves no vote behind in its remaining status directory. A status written before its team
 * started belongs to an older run and is not read.
 */
function readTeamWorkers(stateRoot, sessionId, env) {
  const teamsDir = join(stateRoot, 'state', 'team');
  const strict = env.OMC_TEAM_PHASE_STRICT_FAILURES === '1';
  const workers = [];
  for (const team of subdirectories(teamsDir)) {
    const teamDir = join(teamsDir, team);
    const manifest = readJson(join(teamDir, 'manifest.json'));
    if (!manifest || !sessionId || manifest.leader?.session_id !== sessionId) continue;
    if (teamIsOver(readTeamTasks(teamDir), strict)) continue;
    const startedAt = Date.parse(manifest.created_at);
    const members = currentWorkerNames(teamDir, manifest);
    for (const name of subdirectories(join(teamDir, 'workers'))) {
      if (members && !members.has(name)) continue;
      const status = readJson(join(teamDir, 'workers', name, 'status.json'));
      if (!status) continue;
      const updatedAt = Date.parse(status.updated_at);
      if (!Number.isFinite(startedAt) || !Number.isFinite(updatedAt) || updatedAt < startedAt) continue;
      workers.push({
        id: `${team}/${name}`,
        state: workerRollupState(status.state),
        blockedOnUser: status.state === 'blocked' ? USER_BLOCK_REASON.test(String(status.reason ?? '')) : undefined,
      });
    }
  }
  return workers;
}

/**
 * While a team mode runs, the pane shows the team rollup for working and idle
 * events. A permission or other blocked event keeps its own state. A team worker
 * does not roll up: its own pane shows its own state.
 */
async function withTeamRollup(eventState, stateRoot, cwd, sessionId, env) {
  if (eventState !== 'working' && eventState !== 'idle') return eventState;
  if (env.OMC_TEAM_WORKER) return eventState;
  // No team directory means no workers to roll up; skip the session-state resolution in that common case.
  if (!existsSync(join(stateRoot, 'state', 'team'))) return eventState;
  if (!(await modeActive(stateRoot, cwd, sessionId, 'team')) && !(await modeActive(stateRoot, cwd, sessionId, 'omc-teams'))) return eventState;
  const workers = readTeamWorkers(stateRoot, sessionId, env);
  if (workers.length === 0) return eventState;
  const rollup = rollupTeamState({ workers }).state;
  // The leader is working on its own turn even when no worker is.
  return rollup === 'idle' && eventState === 'working' ? 'working' : rollup;
}

function releaseArgs({ paneId, seq }) {
  return ['pane', 'release-agent', paneId, '--source', HERDR_BRIDGE_SOURCE, '--seq', String(seq)];
}

function skipped(reason) {
  return { attempted: false, ok: false, skipped: true, reason };
}

/**
 * Report one OMC lifecycle event for the pane in `env`. Never throws: a failing
 * Herdr call is returned as `ok: false`.
 *
 * @param {string} event Claude Code hook event name
 * @param {object} input hook payload (cwd, notification_type, blocking, ...)
 * @param {NodeJS.ProcessEnv} env environment carrying HERDR_* and OMC_HERDR_BRIDGE
 * @param {{stateRoot?: string, timeoutMs?: number, seqLock?: object}} [options] state root override (default: resolved from
 *   input.cwd), the per-call time limit, and the seq lock wait limits (the hook entry point passes a short one)
 */
export async function reportHerdrLifecycle(event, input = {}, env = process.env, options = {}) {
  if (!herdrBridgeEnabled(env)) return skipped('herdr-not-detected');
  if (isNestedNonInteractive(env)) return skipped('nested non-interactive session');
  if (!hasTransport(env)) {
    return skipped('no herdr transport (HERDR_SOCKET_PATH or an absolute HERDR_BIN_PATH)');
  }
  try {
    const payload = payloadOf(input);
    const cwd = cwdOf(payload);
    const stateRoot = options.stateRoot ?? await resolveOmcStateRoot(cwd);
    const paneId = env.HERDR_PANE_ID;
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
    if (paneOwnedByLiveOtherSession(stateRoot, paneId, sessionId, sessionOwnerPid(env))) return skipped('pane owned by another live session');
    if (event === 'SessionStart') reconcileStaleAuthority(stateRoot);
    const seqLock = options.seqLock ?? STANDALONE_SEQ_LOCK;
    // A /clear or /resume ends this session and a new one follows in the same pane, so a running workflow keeps the pane.
    // Any other end of the session hands the pane back to Herdr, whatever the workflow state.
    const successorFollows = event === 'SessionEnd' && SUCCESSOR_REASONS.has(payload.reason) && await workflowActive(stateRoot, cwd, sessionId);
    // The next session can claim the pane before this asynchronous SessionEnd runs. A stale end must neither release the pane nor
    // report idle over the successor's authority record.
    if (event === 'SessionEnd' && paneOwnedByAnotherSession(stateRoot, paneId, sessionId)) return skipped('pane owned by another session');
    if (event === 'SessionEnd' && !successorFollows) {
      const seq = nextSeq(stateRoot, HERDR_BRIDGE_SOURCE, seqLock);
      if (seq === null) return skipped(SEQ_LOCK_BUSY_REASON);
      const released = await deliver(env, {
        method: 'pane.release_agent',
        params: { pane_id: paneId, source: HERDR_BRIDGE_SOURCE, seq },
        cliArgs: releaseArgs({ paneId, seq }),
      }, options.timeoutMs ?? CLI_TIMEOUT_MS);
      if (released.ok) clearAuthority(stateRoot, paneId, sessionId);
      return { attempted: true, ok: released.ok, skipped: false, reason: released.detail, seq, released: released.ok };
    }
    const state = await withTeamRollup(mapLifecycleState(event, payload).state, stateRoot, cwd, sessionId, env);
    const seq = nextSeq(stateRoot, HERDR_BRIDGE_SOURCE, seqLock);
    if (seq === null) return skipped(SEQ_LOCK_BUSY_REASON);
    // Only a notification carries free text; every other state is reported without a message.
    const message = event === 'Notification' ? sanitizeMessage(payload.message) : undefined;
    // Persist the sequenced pane handoff under the authority lock before the report is sent. A busy lock skips the report
    // (like a busy sequence lock), and a failed report restores the previous record, so a live report never sits behind an
    // authority record that still names the previous session.
    const claim = claimPaneAuthority(stateRoot, { paneId, sessionId, ownerPid: sessionOwnerPid(env), seq, lock: seqLock });
    if (!claim.acquired) return skipped(AUTHORITY_LOCK_BUSY_REASON);
    const transport = await deliver(env, {
      method: 'pane.report_agent',
      params: {
        pane_id: paneId,
        source: HERDR_BRIDGE_SOURCE,
        agent: HERDR_BRIDGE_AGENT,
        state,
        seq,
        ...(message !== undefined ? { message } : {}),
      },
      cliArgs: reportArgs({ paneId, state, seq, message }),
    }, options.timeoutMs ?? CLI_TIMEOUT_MS);
    if (!transport.ok) {
      const restored = restorePaneAuthority(stateRoot, { paneId, seq, claim, lock: seqLock });
      return {
        attempted: true,
        ok: false,
        skipped: false,
        reason: restored ? transport.detail : `${transport.detail}; authority rollback failed`,
        state,
        seq,
      };
    }
    return { attempted: true, ok: true, skipped: false, reason: transport.detail, state, seq };
  } catch (error) {
    return { attempted: true, ok: false, skipped: false, reason: `report threw: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Hook entry point. The state root lookup runs first, outside the budget. The
 * report then has the budget (250 ms by default) to finish; when it runs out the
 * hook continues and the report's own time limit ends the transport.
 */
export async function reportHerdrHook(event, input, options = {}) {
  if (!herdrBridgeEnabled(process.env)) return null;
  if (!hasTransport(process.env)) return null;
  const budgetMs = options.budgetMs ?? HOOK_BUDGET_MS;
  // The state root lookup runs before the budget starts: the budget bounds the transport, and a slow lookup cannot use it up.
  let stateRoot;
  try {
    stateRoot = options.stateRoot ?? await resolveOmcStateRoot(cwdOf(payloadOf(input)));
  } catch {
    return null;
  }
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([
      reportHerdrLifecycle(event, input, process.env, { ...options, stateRoot, timeoutMs: budgetMs, seqLock: HOOK_SEQ_LOCK }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
