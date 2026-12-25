/* global process */
/**
 * The session coordinator's event log and the hook-side writers of it.
 *
 * One JSON row per event in <coordinator state>/events/<key>.jsonl. A row is written with one appendFileSync call and no lock:
 * a single small write in append mode is not interleaved with another one, and the reader numbers the rows by their line
 * (seq). Text in a row goes through the secret mask (maskSecrets) before it is written.
 *
 * Writers: the Stop hook of the plugin (scripts/persistent-mode.mjs, turn_completed), the session end hook (session_ended),
 * and scripts/coordinator-gate.mjs for the settings-file hooks of a coordinated session (session_registered, turn_failed, and
 * the gate events). A session is recorded only when its key is known: the OMC_COORDINATOR_SESSION_KEY of its environment, or
 * the session_id of a session added with register_session while coordinator.enabled is true.
 */
import { appendFileSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';

const KEY_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
// The longest text kept from a last assistant message. A turn longer than this keeps its start, which is what a reader shows first.
export const TURN_TEXT_MAX_CHARS = 16_000;

export function isCoordinatorKey(value) {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function coordinatorEventsPath(key) {
  if (!isCoordinatorKey(key)) throw new Error('invalid_key: the key must be 1 to 128 letters, digits, "-" or "_"');
  return getGlobalOmcStatePath('coordinator', 'events', `${key}.jsonl`);
}

/** A pending gate record (the question or permission request) the controller reads: <state>/coordinator/gates/<id>.json. */
export function coordinatorGatePath(id) {
  return getGlobalOmcStatePath('coordinator', 'gates', `${assertId(id)}.json`);
}

/** The answer the controller writes to a question gate: <state>/coordinator/answers/<id>.json. */
export function coordinatorAnswerPath(id) {
  return getGlobalOmcStatePath('coordinator', 'answers', `${assertId(id)}.json`);
}

/** The decision the controller writes to a permission gate: <state>/coordinator/permissions/<id>.json. */
export function coordinatorPermissionPath(id) {
  return getGlobalOmcStatePath('coordinator', 'permissions', `${assertId(id)}.json`);
}

function assertId(id) {
  if (!isCoordinatorKey(id)) throw new Error('invalid_key: the id must be 1 to 128 letters, digits, "-" or "_"');
  return id;
}

/**
 * Writes a small JSON file atomically: a temporary file in the same directory, then a rename. A reader never sees a half-written file.
 */
export function writeCoordinatorFile(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(temporary, path);
  return path;
}

/**
 * Like writeCoordinatorFile, but the path must not exist yet: the file is linked into place, so a second writer of the same
 * answer or decision gets EEXIST and never replaces the first one. Used for the gate answers and decisions.
 */
export function writeCoordinatorFileOnce(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(value)}\n`;
  const temporary = `${path}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(temporary, body, { encoding: 'utf8', mode: 0o600 });
  try {
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (error.code === 'EEXIST') throw error;
      // A filesystem without hard links (some bind mounts, network and exFAT shares): an exclusive create keeps the guarantee.
      const fd = openSync(path, 'wx', 0o600);
      try {
        writeSync(fd, body);
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

// Masks every string of an event, at any depth; other values stay as they are.
function maskDeep(value) {
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([field, item]) => [field, maskDeep(item)]));
  return value;
}

// Identifiers and paths are written as they are: a masked id would not match the record it names, and a masked session_id
// would be read back as a session. Free text (messages, tool input, questions, errors) is masked.
const UNMASKED_FIELDS = new Set(['id', 'type', 'session_id', 'cwd']);

/** True when the file is missing, empty, or ends with a newline. A row written after a torn one would otherwise join it and both would be lost. */
function endsWithNewline(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
  } catch {
    return true;
  }
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Appends one event row to the log of the key and returns the row as written. */
export function appendCoordinatorEvent(key, event) {
  const path = coordinatorEventsPath(key);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fields = Object.fromEntries(Object.entries(event).map(([name, value]) => [name, UNMASKED_FIELDS.has(name) ? value : maskDeep(value)]));
  const row = { event_id: randomUUID(), created_at: new Date().toISOString(), ...fields };
  const lead = endsWithNewline(path) ? '' : '\n';
  appendFileSync(path, `${lead}${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
  return row;
}

/** The coordinator is opt-in: coordinator.enabled in .omc-config.json (default off). A bad config reads as off. */
export function coordinatorEnabled() {
  try {
    const path = join(getClaudeConfigDir(), '.omc-config.json');
    if (!existsSync(path)) return false;
    return JSON.parse(readFileSync(path, 'utf8'))?.coordinator?.enabled === true;
  } catch {
    return false;
  }
}

// The registry key of the session with this key or full session id (a session added with register_session, or a started
// session that the host continued as a copy under a new id), or null.
function registryKeyOf(sessionId) {
  try {
    const path = getGlobalOmcStatePath('coordinator', 'sessions.json');
    if (!existsSync(path)) return null;
    const sessions = JSON.parse(readFileSync(path, 'utf8'))?.sessions;
    if (!Array.isArray(sessions)) return null;
    const entry = sessions.find((item) => item?.key === sessionId || item?.sessionId === sessionId);
    return typeof entry?.key === 'string' ? entry.key : null;
  } catch {
    return null;
  }
}

// The session ids the log of a key registered (session_registered rows), or null while the log has none.
function registeredSessionIds(key) {
  const path = coordinatorEventsPath(key);
  if (!existsSync(path)) return null;
  const ids = new Set();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line === '') continue;
    try {
      const row = JSON.parse(line);
      if (row?.type === 'session_registered' && typeof row.session_id === 'string') ids.add(row.session_id);
    } catch {
      // a torn row
    }
  }
  return ids.size > 0 ? ids : null;
}

/**
 * The key a hook writes to: the environment key of a coordinated session, else the session_id of a session the registry
 * holds while coordinator.enabled is on. null when neither applies, so the hook writes nothing.
 */
export function hookCoordinatorKey(data, env = process.env) {
  const sessionId = data?.session_id ?? data?.sessionId;
  const fromEnv = String(env.OMC_COORDINATOR_SESSION_KEY ?? '').trim();
  if (fromEnv !== '') {
    if (!isCoordinatorKey(fromEnv)) return null;
    // A headless claude that a coordinated session starts inherits the key, but its hooks carry another session id, which the
    // session never registered (SessionStart). Such a hook writes nothing.
    const registered = registeredSessionIds(fromEnv);
    if (registered && isCoordinatorKey(sessionId) && !registered.has(sessionId)) return null;
    return fromEnv;
  }
  if (!isCoordinatorKey(sessionId)) return null;
  return coordinatorEnabled() ? registryKeyOf(sessionId) : null;
}

// Masked before it is cut: a secret that crossed the cut would no longer match the mask.
const boundText = (value) => (typeof value === 'string' ? maskSecrets(value).slice(0, TURN_TEXT_MAX_CHARS) : '');

/** Stop hook, no blocking decision left: the turn is complete. Never throws (a log failure never blocks a stop). */
export function recordTurnCompleted(data, env = process.env) {
  try {
    const key = hookCoordinatorKey(data, env);
    if (!key) return false;
    // The working directory goes with the turn: a session that moved into a worktree is read there (read_artifacts).
    const cwd = typeof data?.cwd === 'string' && data.cwd !== '' ? { cwd: data.cwd } : {};
    appendCoordinatorEvent(key, { type: 'turn_completed', session_id: data?.session_id ?? key, last_assistant_message: boundText(data?.last_assistant_message), ...cwd });
    return true;
  } catch {
    return false;
  }
}

/** Session end hook: the session is over. Never throws. */
export function recordSessionEnded(data, env = process.env) {
  try {
    const key = hookCoordinatorKey(data, env);
    if (!key) return false;
    appendCoordinatorEvent(key, { type: 'session_ended', session_id: data?.session_id ?? key });
    return true;
  } catch {
    return false;
  }
}
