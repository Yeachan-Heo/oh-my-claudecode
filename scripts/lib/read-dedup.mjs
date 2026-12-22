/* global process */

// Unchanged-file read placeholder (OMC_READ_DEDUP=1, off by default).
//
// The Read tool keeps every result in the conversation, so reading a file again while its content is still in the
// history only adds tokens. PostToolUse records what an agent read: one record per file (keyed by realpath, with the
// mtime, size and inode it had then), in one state file per session and agent, since a subagent starts with a fresh
// context and does not hold what its parent read. PreToolUse refuses a Read that would return content the agent still
// holds. The refusal names the way out: the identical call repeated right after the refusal goes through and drops the
// record, so a model that really lost the content gets it back. A write or an edit forgets its file. The host can drop
// old tool results without a hook event, so the SessionStart sources compact, clear, resume and fork forget every file
// of the session.
//
// The idea follows qwen-code's read-dedup design (docs/design/read-dedup-convergence.md, Apache-2.0); the code is OMC's own.
//
// `context.readDedup.allowPaths` takes read-budget glob patterns that are never refused. Automatic memory files, PDFs,
// notebooks, images and empty files are never refused either. Every function fails open: an I/O error or a malformed
// state file lets the read through.

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, extname, isAbsolute, join, resolve } from 'path';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, countLines, isAllowlisted } from './read-budget-preflight.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { resolveSessionStatePathsForHook } from './state-root.mjs';

const FILE_PREFIX = 'read-dedup-';
// The pattern of the canonical session path helper: a session id outside it has no state file.
const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
// A state file that no session has written for this long is removed when a new session creates its file.
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// At most this many records per state file: the least recently read are dropped first.
const MAX_RECORDS = 500;
const MAIN_AGENT = 'main';
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit']);
const NEVER_REFUSED_EXTENSIONS = new Set(['.pdf', '.ipynb', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);
// Automatic memory lives under ~/.claude/projects/<project>/memory/.
const AUTO_MEMORY = /[\\/]\.claude[\\/]projects[\\/][^\\/]+[\\/]memory[\\/]/;

export function readDedupEnabled(env = process.env) {
  return String(env.OMC_READ_DEDUP ?? '').trim() === '1';
}

// The agent id becomes part of the canonical state filename: any character outside [A-Za-z0-9_-] is replaced.
function agentPart(agentId) {
  const part = String(agentId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120);
  return part || MAIN_AGENT;
}

// The per-agent state file of one session, resolved through the canonical session path adapter
// (<omc root>/state/sessions/<session>/read-dedup-<agent>.json). A session id the helper rejects has no file.
async function stateFile(directory, sessionId, agentId) {
  if (typeof directory !== 'string' || !directory || !sessionId || !SESSION_ID_PATTERN.test(sessionId)) return null;
  try {
    const paths = await resolveSessionStatePathsForHook(directory, 'read-dedup', sessionId, {
      fileName: `${FILE_PREFIX}${agentPart(agentId)}.json`,
    });
    return paths.writePath || null;
  } catch {
    return null;
  }
}

function loadRecords(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Removes the read-dedup state files of other sessions under the sessions root that have not been written within the retention window.
function pruneStaleFiles(keep) {
  const sessionsRoot = dirname(dirname(keep));
  const cutoff = Date.now() - RETENTION_MS;
  let sessions;
  try {
    sessions = readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of sessions) {
    if (!entry.isDirectory()) continue;
    const sessionDir = join(sessionsRoot, entry.name);
    let names;
    try {
      names = readdirSync(sessionDir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.startsWith(FILE_PREFIX) || !name.endsWith('.json')) continue;
      const path = join(sessionDir, name);
      if (path === keep) continue;
      try {
        if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
      } catch {
        // Best effort: a file that cannot be read or removed stays.
      }
    }
  }
}

function saveRecords(file, records) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(records));
  renameSync(temp, file);
}

function regularFile(filePath) {
  try {
    const real = realpathSync(filePath);
    const stats = statSync(real);
    return stats.isFile() ? { real, stats } : null;
  } catch {
    return null;
  }
}

function recordKey(filePath) {
  try {
    return realpathSync(filePath);
  } catch {
    return resolve(filePath);
  }
}

// The file is the one the record was made for when its mtime, size and inode still match.
function sameFile(record, stats) {
  return Boolean(record) && record.mtimeMs === stats.mtimeMs && record.size === stats.size && record.ino === stats.ino;
}

// Only offset and limit make a targeted read; without them the Read tool returns the whole file.
function rangeKey(input) {
  const offset = input.offset ?? null;
  const limit = input.limit ?? null;
  if (offset === null && limit === null) return null;
  return `${offset}:${limit}`;
}

// A call without a range returns the whole file when the file fits the Read budget (the Read tool has no parameter that lifts it).
function readsWholeFile(input, real, stats) {
  if (rangeKey(input) !== null) return false;
  return stats.size <= DEFAULT_MAX_BYTES && countLines(real, stats.size) <= DEFAULT_MAX_LINES;
}

// The state file of one session and agent is read, changed and saved under its lock: the hooks of parallel calls run as separate processes.
// A lock that is not taken fails open (the caller's read goes through), like every other error here.
function updateRecords(file, update) {
  mkdirSync(dirname(file), { recursive: true });
  return withStateFileLockSync(file, () => update(loadRecords(file))).value;
}

/**
 * PostToolUse: remember a Read of this agent, or forget a file that was written or edited.
 *
 * @param {object} args
 * @param {string} args.directory - The hook cwd; the session state root is resolved from it.
 * @param {string} args.sessionId - Session id; nothing is recorded without one.
 * @param {string} [args.agentId] - Subagent id; empty for the main agent.
 * @param {string} args.toolName - Claude Code tool name.
 * @param {object} [args.toolInput] - Tool input payload.
 * @param {string} args.filePath - The file the tool acted on, absolute.
 * @param {object} [args.env=process.env]
 */
export async function recordReadDedup({ directory, sessionId, agentId = '', toolName, toolInput, filePath, env = process.env }) {
  if (!readDedupEnabled(env) || !directory || !sessionId || typeof filePath !== 'string') return;
  try {
    const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
    const file = await stateFile(directory, sessionId, agentId);
    if (!file) return;
    if (WRITE_TOOLS.has(toolName)) {
      updateRecords(file, (records) => {
        const key = recordKey(filePath);
        if (!Object.hasOwn(records, key)) return;
        delete records[key];
        saveRecords(file, records);
      });
      return;
    }
    if (toolName !== 'Read') return;
    const found = regularFile(filePath);
    if (!found) return;
    const { real, stats } = found;
    const created = !existsSync(file);
    updateRecords(file, (records) => {
      const previous = sameFile(records[real], stats) ? records[real] : null;
      const range = rangeKey(input);
      // Re-inserted at the end, so the record order is the order of the last read.
      delete records[real];
      records[real] = {
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        ino: stats.ino,
        residentFull: readsWholeFile(input, real, stats) || (range !== null && previous?.residentFull === true),
        residentRange: range,
        deniedKey: null,
      };
      const keys = Object.keys(records);
      for (const key of keys.slice(0, Math.max(0, keys.length - MAX_RECORDS))) delete records[key];
      saveRecords(file, records);
    });
    if (created) pruneStaleFiles(file);
  } catch {
    // Fail open: a record that could not be written means the next repeat is read again.
  }
}

// After a full read every targeted read is held, so another range is refused too: only the identical repeat goes through.
function denyReason(displayPath, fullyResident) {
  const way = fullyResident
    ? 'repeat the identical call right away and it will be returned.'
    : 'repeat the identical call right away and it will be returned, or read with a different offset and limit.';
  return (
    `[READ DEDUP] ${displayPath} is unchanged since your last Read in this conversation, so its content is still in the context. ` +
    `Use the earlier result. If you no longer have it, ${way} Off switch: unset OMC_READ_DEDUP.`
  );
}

/**
 * PreToolUse: decide whether a Read repeats content the agent still holds.
 *
 * @param {object} args
 * @param {string} args.directory - The hook cwd; the session state root is resolved from it.
 * @param {string} args.sessionId - Session id; nothing is refused without one.
 * @param {string} [args.agentId] - Subagent id; empty for the main agent.
 * @param {object} args.toolInput - Tool input payload of the Read.
 * @param {string} [args.cwd] - Directory used to resolve a relative path (`directory` when omitted).
 * @param {Function} [args.loadConfig] - Resolved OMC config loader (`context.readDedup.allowPaths`).
 * @param {object} [args.env=process.env]
 * @returns {Promise<string | null>} The refusal reason, or null when the Read goes through.
 */
export async function readDedupDenial({ directory, sessionId, agentId = '', toolInput, cwd, loadConfig, env = process.env }) {
  if (!readDedupEnabled(env) || !directory || !sessionId) return null;
  try {
    const base = cwd || directory;
    const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
    const rawPath = typeof input.file_path === 'string' ? input.file_path.trim() : '';
    if (!rawPath) return null;
    const found = regularFile(isAbsolute(rawPath) ? rawPath : resolve(base, rawPath));
    if (!found) return null;
    const { real, stats } = found;
    if (stats.size === 0 || NEVER_REFUSED_EXTENSIONS.has(extname(real).toLowerCase()) || AUTO_MEMORY.test(real)) return null;
    const config = typeof loadConfig === 'function' ? loadConfig()?.context?.readDedup ?? null : null;
    if (isAllowlisted(config, real, base)) return null;

    const file = await stateFile(directory, sessionId, agentId);
    if (!file) return null;
    const range = rangeKey(input);
    const requestKey = range ?? 'full';
    return updateRecords(file, (records) => {
      const record = sameFile(records[real], stats) ? records[real] : null;
      if (!record) return null;
      const held = record.residentFull === true || (range !== null && record.residentRange === range);
      if (!held) {
        if (record.deniedKey) {
          records[real] = { ...record, deniedKey: null };
          saveRecords(file, records);
        }
        return null;
      }
      if (record.deniedKey === requestKey) {
        // The identical call right after a refusal: the model asked again, so it no longer holds the content.
        records[real] = { ...record, residentFull: false, residentRange: null, deniedKey: null };
        saveRecords(file, records);
        return null;
      }
      records[real] = { ...record, deniedKey: requestKey };
      saveRecords(file, records);
      return denyReason(rawPath, record.residentFull === true);
    }) ?? null;
  } catch {
    return null;
  }
}

/**
 * SessionStart (compact, clear, resume, fork): forget every file of the session, whatever agent read it.
 *
 * @param {string} directory - The hook cwd; the session state root is resolved from it.
 * @param {string} sessionId
 */
export async function clearReadDedupSession(directory, sessionId) {
  if (!directory || !sessionId || !SESSION_ID_PATTERN.test(sessionId)) return;
  try {
    const paths = await resolveSessionStatePathsForHook(directory, 'read-dedup', sessionId, {
      fileName: `${FILE_PREFIX}${MAIN_AGENT}.json`,
    });
    const dir = dirname(paths.writePath || '');
    for (const name of readdirSync(dir)) {
      if (name.startsWith(FILE_PREFIX) && name.endsWith('.json')) rmSync(join(dir, name), { force: true });
    }
  } catch {
    // Fail open: records that could not be removed are refused once, and the identical repeat goes through.
  }
}
