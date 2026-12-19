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
import { withStateFileLockSync } from './state-lock.mjs';
import { resolveOmcStateRoot } from './state-root.mjs';

export const HERDR_BRIDGE_SOURCE = 'omc:runtime';
export const HERDR_BRIDGE_AGENT = 'claude';

const CLI_TIMEOUT_MS = 5000;
export const MAX_MESSAGE_LEN = 120;
const ABS_PATH_PATTERN = /(?:\/[^\s:]+){2,}|[a-zA-Z]:\\[^\s]+/g;
// Hooks wait for the bridge at most this long; the report may still finish after the hook moves on.
const HOOK_BUDGET_MS = 250;
const PANE_ID_PATTERN = /^w[0-9a-z]+:p[0-9a-z]+$/i;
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
 * process. Every value is timestamp-scale (never below the clock), so a value
 * issued without the lock still sorts above the persisted values before it.
 */
export function nextSeq(stateRoot, source = HERDR_BRIDGE_SOURCE) {
  const path = herdrSeqPath(stateRoot, source);
  const candidate = () => Math.max(readSeq(path) + 1, Date.now());
  mkdirSync(dirname(path), { recursive: true });
  let persisted;
  withStateFileLockSync(path, () => {
    persisted = candidate();
    atomicWriteFileSync(path, `${JSON.stringify({ seq: persisted, updated_at: new Date().toISOString() })}\n`);
  });
  // Written under the lock; a failed release after the write still leaves a valid, unsent value.
  if (persisted !== undefined) return persisted;
  // Lock contention: the report is not dropped. Nothing is persisted, so the next locked call takes the clock again.
  return candidate();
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

/** True when `<mode>-state.json` is active: session-scoped when present, else the legacy file. */
function modeActive(stateRoot, sessionId, mode) {
  const legacy = join(stateRoot, 'state', `${mode}-state.json`);
  const scoped = typeof sessionId === 'string' && sessionId
    ? join(stateRoot, 'state', 'sessions', sessionId, `${mode}-state.json`)
    : null;
  const path = scoped && existsSync(scoped) ? scoped : legacy;
  if (!existsSync(path)) return false;
  try {
    return JSON.parse(readFileSync(path, 'utf8'))?.active === true;
  } catch {
    // an unreadable state file counts as inactive
    return false;
  }
}

/**
 * True while an OMC workflow that outlives one Stop is active. The release of the
 * pane waits for those, as the state files budget-guard reads describe them.
 */
function workflowActive(stateRoot, sessionId) {
  return WORKFLOW_MODES.some((mode) => modeActive(stateRoot, sessionId, mode));
}

function authorityPath(stateRoot) {
  return join(stateRoot, 'adapters', 'herdr', 'authority.json');
}

/** The authority record, or null when none is recorded or it cannot be read. */
export function readAuthority(stateRoot) {
  try {
    return JSON.parse(readFileSync(authorityPath(stateRoot), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Record that this OMC session owns the pane. The owner is the parent process of
 * the hook, which is the Claude Code process for hooks that run in the trusted
 * worker; a crash of that owner is what the record lets the next SessionStart see.
 */
function recordAuthority(stateRoot, { paneId, sessionId }) {
  const now = new Date().toISOString();
  const existing = readAuthority(stateRoot);
  mkdirSync(dirname(authorityPath(stateRoot)), { recursive: true });
  atomicWriteFileSync(authorityPath(stateRoot), `${JSON.stringify({
    pane_id: paneId,
    source: HERDR_BRIDGE_SOURCE,
    owner_pid: process.ppid,
    session_id: sessionId,
    acquired_at: existing?.acquired_at ?? now,
    updated_at: now,
  }, null, 2)}\n`);
}

function clearAuthority(stateRoot) {
  rmSync(authorityPath(stateRoot), { force: true });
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

/** Clear an authority record whose owner process is gone (a crash left it behind). */
export function reconcileStaleAuthority(stateRoot) {
  const record = readAuthority(stateRoot);
  if (!record || ownerAlive(record.owner_pid)) return false;
  clearAuthority(stateRoot);
  return true;
}

const USER_BLOCK_REASON = /(user|input|approval|permission|decision|confirm|review)/i;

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
export function rollupTeamState({ workers = [], leaderBlockedOnUser = false, runTerminal = false }) {
  let working = 0;
  let blockedOnUser = 0;
  for (const worker of workers) {
    if (worker.state === 'working') working += 1;
    else if (worker.state === 'blocked' && worker.blockedOnUser !== false) blockedOnUser += 1;
  }
  if (leaderBlockedOnUser) return { state: 'blocked', reason: 'Leader is blocked on user action.' };
  if (blockedOnUser > 0) return { state: 'blocked', reason: `${blockedOnUser} worker blocked on user action.` };
  if (working > 0) return { state: 'working', reason: `${working} worker active.` };
  return {
    state: 'idle',
    reason: runTerminal ? 'Run reached a terminal state; no active workers.' : 'No active or user-blocked workers.',
  };
}

/** Every worker status under the team state root: state/team/<team>/workers/<worker>/status.json. */
function readTeamWorkers(stateRoot) {
  const teamsDir = join(stateRoot, 'state', 'team');
  if (!existsSync(teamsDir)) return [];
  const workers = [];
  let teams = [];
  try {
    teams = readdirSync(teamsDir);
  } catch {
    return workers;
  }
  for (const team of teams) {
    let names = [];
    try {
      names = readdirSync(join(teamsDir, team, 'workers'));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const status = JSON.parse(readFileSync(join(teamsDir, team, 'workers', name, 'status.json'), 'utf8'));
        workers.push({
          id: `${team}/${name}`,
          state: workerRollupState(status.state),
          blockedOnUser: status.state === 'blocked' ? USER_BLOCK_REASON.test(String(status.reason ?? '')) : undefined,
        });
      } catch {
        // a worker without a readable status is not counted
      }
    }
  }
  return workers;
}

/**
 * While a team mode runs, the pane shows the team rollup for working and idle
 * events. A permission or other blocked event keeps its own state.
 */
function withTeamRollup(eventState, stateRoot, sessionId) {
  if (eventState !== 'working' && eventState !== 'idle') return eventState;
  if (!modeActive(stateRoot, sessionId, 'team') && !modeActive(stateRoot, sessionId, 'omc-teams')) return eventState;
  const workers = readTeamWorkers(stateRoot);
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
 * @param {{stateRoot?: string, timeoutMs?: number}} [options] state root override (default: resolved from
 *   input.cwd) and the per-call time limit
 */
export async function reportHerdrLifecycle(event, input = {}, env = process.env, options = {}) {
  if (!herdrBridgeEnabled(env)) return skipped('herdr-not-detected');
  if (!socketPathFrom(env) && !resolveTrustedHerdrBin(env.HERDR_BIN_PATH)) {
    return skipped('no herdr transport (HERDR_SOCKET_PATH or an absolute HERDR_BIN_PATH)');
  }
  try {
    const payload = input && typeof input === 'object' ? input : {};
    const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : process.cwd();
    const stateRoot = options.stateRoot ?? await resolveOmcStateRoot(cwd);
    const paneId = env.HERDR_PANE_ID;
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id : undefined;
    if (event === 'SessionStart') reconcileStaleAuthority(stateRoot);
    if (event === 'SessionEnd' && !workflowActive(stateRoot, sessionId)) {
      // Whole-session shutdown with no workflow left: hand the pane back to Herdr.
      const seq = nextSeq(stateRoot);
      const released = await deliver(env, {
        method: 'pane.release_agent',
        params: { pane_id: paneId, source: HERDR_BRIDGE_SOURCE, seq },
        cliArgs: releaseArgs({ paneId, seq }),
      }, options.timeoutMs ?? CLI_TIMEOUT_MS);
      if (released.ok) clearAuthority(stateRoot);
      return { attempted: true, ok: released.ok, skipped: false, reason: released.detail, seq, released: released.ok };
    }
    const state = withTeamRollup(mapLifecycleState(event, payload).state, stateRoot, sessionId);
    const seq = nextSeq(stateRoot);
    // Only a notification carries free text; every other state is reported without a message.
    const message = event === 'Notification' ? sanitizeMessage(payload.message) : undefined;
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
    if (transport.ok) recordAuthority(stateRoot, { paneId, sessionId });
    return { attempted: true, ok: transport.ok, skipped: false, reason: transport.detail, state, seq };
  } catch (error) {
    return { attempted: true, ok: false, skipped: false, reason: `report threw: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * Hook entry point: reports within the hook budget (250 ms by default). When the
 * budget runs out the hook continues; the report is given the same time limit, so
 * it does not hold the hook process open either.
 */
export async function reportHerdrHook(event, input, options = {}) {
  if (!herdrBridgeEnabled(process.env)) return null;
  const budgetMs = options.budgetMs ?? HOOK_BUDGET_MS;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([
      reportHerdrLifecycle(event, input, process.env, { ...options, timeoutMs: budgetMs }),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
