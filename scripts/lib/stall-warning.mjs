/* global process, Buffer */

// Stall warning (OMC_STALL_WARNING=log|warn, off by default; loaded lazily by post-tool-verifier.mjs and session-start.mjs).
//
// tool-loop-warning.mjs catches one call that repeats with the same result. This module catches different calls that keep returning
// results already seen: after STALL_RUN responses in a row that bring nothing new, the agent gets one note and the user one system
// message, once per streak. A response is new when its sha256 is not among the last WINDOW response hashes of the same session and
// agent. Only hashes are stored, never text.
//
// Not counted (no state change): a response under MIN_BYTES, and the calls isExempt of tool-loop-warning.mjs exempts (sleep,
// gh run watch, status tools, Agent and Task). A successful Write, Edit, MultiEdit or NotebookEdit resets the count and forgets the hashes. A new
// result resets the streak. clearStallWarningSession (SessionStart compact and clear) forgets every agent of the session.
//
// Switch: OMC_STALL_WARNING=log records each streak in the module's log (stall-warnings.jsonl in the session directory) and nothing
// else; warn also returns the note for the model and the system message for the user. Any other value is off: no state file, no log.
// Every error is fail-open: a broken or unreadable state file never blocks a tool.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { withStateFileLockAtPathSync } from './state-lock.mjs';
import { resolveSessionStatePathsForHook } from './state-root.mjs';
import { isExempt, loopWarningConfig, normalizeResponse } from '../tool-loop-warning.mjs';

const STALL_RUN = 6;
const WINDOW = 64;
const MIN_BYTES = 32;
const FILE_PREFIX = 'stall-warning-';
const LOG_FILE = 'stall-warnings.jsonl';
const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/; // the pattern of the canonical session path helper
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const LOCK_ATTEMPTS = 50;
const LOCK_BUSY_MS = 600;
const LOCK_PROBE_MS = 900;
const LOCK_TOTAL_MS = 1800;

const NOTE = `[stall warning] ${STALL_RUN} tool results in a row brought nothing new: the same output keeps coming back. `
  + 'Change approach instead of repeating these calls.';
const SYSTEM_MESSAGE = `[OMC] ${STALL_RUN} tool results in a row brought nothing new; the agent may be stalled.`;

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** The state file of the input's context: one per session and agent, in the session state path of the canonical helper. '' when there is none. */
export async function stallStatePath(directory, data) {
  const session = typeof data.session_id === 'string' ? data.session_id : '';
  if (!SESSION_ID_PATTERN.test(session) || typeof directory !== 'string' || !directory) return '';
  const agent = typeof data.agent_id === 'string' ? data.agent_id : '';
  const agentPart = agent.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || 'main';
  try {
    const paths = await resolveSessionStatePathsForHook(directory, 'stall-warning', session, { fileName: `${FILE_PREFIX}${agentPart}.json` });
    return paths.writePath || '';
  } catch {
    return '';
  }
}

/** The log of the module: next to the state file, in the session directory. */
export function stallLogPathOf(statePath) {
  return join(dirname(statePath), LOG_FILE);
}

function freshState() {
  return { hashes: [], streak: 0, notified: false };
}

function readState(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return freshState();
  }
  if (!raw || typeof raw !== 'object') return freshState();
  const hashes = Array.isArray(raw.hashes)
    ? raw.hashes.filter((hash) => typeof hash === 'string' && HASH_PATTERN.test(hash)).slice(-WINDOW)
    : [];
  return {
    hashes,
    streak: Number.isInteger(raw.streak) && raw.streak > 0 ? raw.streak : 0,
    notified: raw.notified === true,
  };
}

/** Reads the state, applies change and writes it back, all under the state lock. Null when the lock is not taken. */
function updateState(path, change) {
  mkdirSync(dirname(path), { recursive: true });
  const locked = withStateFileLockAtPathSync(`${path}.lock`, () => {
    const state = readState(path);
    const outcome = change(state);
    atomicWriteFileSync(path, JSON.stringify(state));
    return outcome;
  }, true, LOCK_ATTEMPTS, LOCK_BUSY_MS, LOCK_PROBE_MS, LOCK_TOTAL_MS);
  return locked.acquired ? locked.value : null;
}

/** Counts one response by its hash. Returns the streak when this response completes a run that is not noted yet, else null. */
function countResponse(state, hash) {
  const seen = state.hashes.includes(hash);
  state.hashes = [...state.hashes, hash].slice(-WINDOW);
  if (!seen) {
    state.streak = 0;
    state.notified = false;
    return null;
  }
  state.streak += 1;
  if (state.streak < STALL_RUN || state.notified) return null;
  state.notified = true;
  return state.streak;
}

/** A successful edit: the count and the hashes start again. */
function resetState(state) {
  state.hashes = [];
  state.streak = 0;
  state.notified = false;
  return null;
}

function appendLogRow(statePath, data, tool, streak) {
  try {
    const row = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      session_id: data.session_id,
      agent_id: typeof data.agent_id === 'string' ? data.agent_id : '',
      kind: 'stall',
      tool,
      streak,
    };
    appendFileSync(stallLogPathOf(statePath), `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    // the log is advisory
  }
}

/**
 * One PostToolUse call. Returns null, or { note, systemMessage } in warn mode when this call completes a streak. In log mode the
 * streak is written to the log and nothing is returned. Errors give null.
 *
 * @param {object} data - The PostToolUse input (masked): session_id, agent_id, tool_name, tool_input, tool_response.
 * @param {string} directory - The hook cwd; the state root is resolved from it.
 * @param {object} [env=process.env]
 */
export async function evaluateStallWarning(data, directory, env = process.env) {
  const mode = String(env.OMC_STALL_WARNING ?? '').trim();
  if ((mode !== 'log' && mode !== 'warn') || !data || typeof data !== 'object') return null;
  try {
    const tool = typeof data.tool_name === 'string' ? data.tool_name : '';
    if (!tool || typeof data.session_id !== 'string') return null;
    if (isExempt(tool, data.tool_input ?? {}, loopWarningConfig(env).mcpSuffixes)) return null;
    const { text, error } = normalizeResponse(data.tool_response);
    const edit = EDIT_TOOLS.has(tool) && !error;
    const counted = Buffer.byteLength(text, 'utf8') >= MIN_BYTES;
    if (!edit && !counted) return null;
    const path = await stallStatePath(directory, data);
    // An edit with no state file has nothing to reset: no file is created for it.
    if (!path || (edit && !existsSync(path))) return null;
    const streak = updateState(path, edit ? resetState : (state) => countResponse(state, sha256(text)));
    if (streak === null) return null;
    appendLogRow(path, data, tool, streak);
    return mode === 'warn' ? { note: NOTE, systemMessage: SYSTEM_MESSAGE } : null;
  } catch {
    return null;
  }
}

/**
 * SessionStart (compact, clear): forgets the counts of every agent of the session. The host may have dropped the earlier results, so
 * the responses that follow are counted from the start.
 *
 * @param {string} directory - The hook cwd; the state root is resolved from it.
 * @param {string} sessionId
 */
export async function clearStallWarningSession(directory, sessionId) {
  if (!directory || typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    const paths = await resolveSessionStatePathsForHook(directory, 'stall-warning', sessionId, { fileName: `${FILE_PREFIX}main.json` });
    if (!paths.writePath) return;
    const dir = dirname(paths.writePath);
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(FILE_PREFIX)) continue;
      try {
        rmSync(join(dir, name), { force: true });
      } catch {
        // kept: the next response that is new starts the count again
      }
    }
  } catch {
    // fail open
  }
}
