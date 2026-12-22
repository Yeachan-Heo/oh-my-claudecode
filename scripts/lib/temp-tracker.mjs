/**
 * Tracking and cleanup of temporary files created by tool calls (opt-in: OMC_TEMP_CLEANUP=track|clean, default off).
 *
 * Idea and category rules from hermes-agent's disk-cleanup plugin (MIT, plugins/disk-cleanup/disk_cleanup.py):
 * a file a Write call created (its response is of type create) and that matches a test or temp name is tracked; test files
 * go when their session ends, temp files after seven days. Scope is os.tmpdir() only, and never a project: the project
 * directory, a directory with a .git entry, the scratchpad and claude-* trees are excluded.
 *
 * State per session: <stateDir>/sessions/<sessionId>/temp-tracked.json (with a .bak copy of the previous state).
 * Decisions are appended to <stateDir>/temp-cleanup.log.
 */
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';

export const TEMP_CLEANUP_ENV = 'OMC_TEMP_CLEANUP';
export const TEMP_TRACKED_FILE = 'temp-tracked.json';
export const TEMP_CLEANUP_LOG = 'temp-cleanup.log';
export const TEMP_CLEANUP_MAX_PER_RUN = 200;
export const TEMP_MAX_AGE_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_ID_ALLOWLIST = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const TEST_NAME = /^test_|\.test\./;
const TEMP_NAME = /^tmp_|\.tmp$|^scratch_/;

/** @returns {'off' | 'track' | 'clean'} */
export function tempCleanupMode(env = process.env) {
  const raw = env[TEMP_CLEANUP_ENV];
  return raw === 'track' || raw === 'clean' ? raw : 'off';
}

function categoryOf(name) {
  if (TEST_NAME.test(name)) return 'test';
  if (TEMP_NAME.test(name)) return 'temp';
  return null;
}

// True when path lies inside dir. Both are resolved paths.
function isInside(dir, path) {
  const rel = relative(dir, path);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function realpathOr(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * Classifies a file a tool call touched. Returns null unless it is a regular file (not a symlink) whose real path lies
 * under the temp root, outside any claude-* directory, the scratchpad, the project directory and any git project, and whose
 * name is a test or temp name.
 *
 * @returns {{ category: 'test' | 'temp', path: string, inode: number, size: number } | null}
 */
export function classifyTempFile(filePath, { tmpRoot = tmpdir(), scratchpadDir, projectDir } = {}) {
  if (typeof filePath !== 'string' || filePath === '') return null;
  const category = categoryOf(basename(filePath));
  if (!category) return null;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return null;
    const path = realpathSync(filePath);
    const root = realpathSync(tmpRoot);
    if (!isInside(root, path)) return null;
    if (relative(root, path).split(sep).some((segment) => segment.startsWith('claude-'))) return null;
    if (scratchpadDir && isInside(realpathOr(scratchpadDir), path)) return null;
    if (projectDir && isInside(realpathOr(projectDir), path)) return null;
    if (inGitTree(root, path)) return null;
    return { category, path, inode: stat.ino, size: stat.size };
  } catch {
    return null;
  }
}

// True when a directory from the file's own directory up to the temp root (exclusive) holds a .git entry.
function inGitTree(root, path) {
  for (let dir = dirname(path); isInside(root, dir); dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return true;
  }
  return false;
}

/**
 * Paths a PostToolUse payload names as created files: a Write whose response is of type create (an overwrite is of type
 * update and is not tracked), and a Bash call that starts with mktemp (the first line of its output is the path).
 *
 * @returns {string[]}
 */
export function tempPathsOfToolCall(toolName, toolInput, toolResponse) {
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (toolName === 'Write' && typeof input.file_path === 'string' && toolResponse?.type === 'create') return [input.file_path];
  if (toolName === 'Bash' && typeof input.command === 'string' && /^\s*mktemp\b/.test(input.command)) {
    const output = typeof toolResponse === 'string' ? toolResponse : toolResponse?.stdout;
    const first = typeof output === 'string' ? output.split('\n')[0].trim() : '';
    return first ? [first] : [];
  }
  return [];
}

function sessionFile(stateDir, sessionId) {
  return join(stateDir, 'sessions', sessionId, TEMP_TRACKED_FILE);
}

/**
 * Reads a session file; a corrupt or missing file falls back to its .bak copy, then to an empty state.
 * @returns {{ sessionId: string, endedAt: string | null, entries: Array<Record<string, unknown>> }}
 */
export function readTempTracked(file) {
  const sessionId = basename(dirname(file));
  for (const candidate of [file, `${file}.bak`]) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
        return {
          sessionId,
          endedAt: typeof parsed.endedAt === 'string' ? parsed.endedAt : null,
          entries: parsed.entries.filter((entry) => entry && typeof entry === 'object'),
        };
      }
    } catch {
      // Missing or corrupt: try the next copy.
    }
  }
  return { sessionId, endedAt: null, entries: [] };
}

function parsesAsJson(file) {
  try {
    JSON.parse(readFileSync(file, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

/** Atomic write: temp file, then rename. The previous state is kept as .bak when it parses. */
export function writeTempTracked(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const body = { version: 1, sessionId: basename(dirname(file)), endedAt: data.endedAt ?? null, entries: data.entries };
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify(body, null, 2));
  if (existsSync(file) && parsesAsJson(file)) copyFileSync(file, `${file}.bak`);
  renameSync(tmp, file);
}

/**
 * Tracks a file a tool call created. Returns true when a new row was written.
 * @returns {boolean}
 */
export function trackTempFile({ stateDir, sessionId, filePath, tmpRoot, scratchpadDir, projectDir, now = new Date() }) {
  if (typeof sessionId !== 'string' || !SESSION_ID_ALLOWLIST.test(sessionId)) return false;
  const root = realpathOr(tmpRoot ?? tmpdir());
  const hit = classifyTempFile(filePath, { tmpRoot: root, scratchpadDir, projectDir });
  if (!hit) return false;
  const file = sessionFile(stateDir, sessionId);
  const data = readTempTracked(file);
  if (data.entries.some((entry) => entry.path === hit.path)) return false;
  data.entries.push({
    path: hit.path,
    inode: hit.inode,
    size: hit.size,
    category: hit.category,
    trackedAt: now.toISOString(),
    sessionId,
    tmpRoot: root,
  });
  // A session that tracks a file is live: an ended mark left by an earlier sweep no longer applies to it.
  writeTempTracked(file, { endedAt: null, entries: data.entries });
  return true;
}

function listSessionFiles(stateDir, first) {
  const sessionsDir = join(stateDir, 'sessions');
  let names;
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  return names
    .filter((name) => SESSION_ID_ALLOWLIST.test(name))
    .sort((a, b) => Number(b === first) - Number(a === first) || (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => join(sessionsDir, name, TEMP_TRACKED_FILE))
    .filter((file) => existsSync(file));
}

/** Every tracked row under stateDir, with its session id. */
export function listTempTracked(stateDir) {
  return listSessionFiles(stateDir).flatMap((file) => readTempTracked(file).entries.map((entry) => ({ ...entry, sessionId: basename(dirname(file)) })));
}

function isDue(entry, { endingNow, endedAt, now }) {
  if (entry.category === 'test') return endingNow || endedAt !== null;
  if (entry.category === 'temp') return now.getTime() - Date.parse(entry.trackedAt) > TEMP_MAX_AGE_DAYS * DAY_MS;
  return false;
}

// Removes a session's tracking state and its .bak copy.
function removeTempTrackedFiles(file) {
  for (const path of [file, `${file}.bak`]) {
    try {
      unlinkSync(path);
    } catch {
      // Already gone.
    }
  }
}

function appendLog(stateDir, now, action, path, reason) {
  try {
    mkdirSync(stateDir, { recursive: true });
    appendFileSync(join(stateDir, TEMP_CLEANUP_LOG), `${now.toISOString()} ${action} ${path} ${reason}\n`);
  } catch {
    // The log is an audit aid; it never breaks cleanup.
  }
}

// The reason of a row kept for a file in another temp folder: a cleaner whose TMPDIR differs does not classify that file.
const OTHER_TEMP_ROOT = 'other temp root';

// Returns null when the entry may be deleted, or the reason it must only be dropped from tracking. The state file is read back
// without an integrity check, so the file must still be one the tracker would track now: the scope rule runs again here.
function dropReason(entry, tmpRoot) {
  let stat;
  try {
    stat = lstatSync(entry.path);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'not a regular file';
  if (stat.ino !== entry.inode) return 'inode changed';
  if (realpathOr(entry.path) !== entry.path) return 'path moved';
  const hit = classifyTempFile(entry.path, { tmpRoot });
  if (!hit || hit.path !== entry.path || hit.category !== entry.category) {
    if (isInside(realpathOr(tmpRoot), entry.path)) return 'out of scope';
    return trackedInOtherRoot(entry) ? OTHER_TEMP_ROOT : 'out of scope';
  }
  return null;
}

// True when a row was tracked under another temp folder (its tmpRoot) and its file still lies there as a tracked file would.
// A hand-written row, or one written before tmpRoot was recorded, has no tmpRoot and is refused.
function trackedInOtherRoot(entry) {
  if (typeof entry.tmpRoot !== 'string' || entry.tmpRoot === '') return false;
  const hit = classifyTempFile(entry.path, { tmpRoot: entry.tmpRoot });
  return hit !== null && hit.path === entry.path && hit.category === entry.category;
}

/**
 * Deletes due tracked files (test files of the ending session or of an ended session, temp files older than seven
 * days), at most `max` per run. Entries that no longer match their tracked file are dropped without deleting anything.
 * A session whose test files were left over is marked ended, so a later session end collects them.
 *
 * @returns {{ deleted: string[], candidates: string[] }}
 */
export function sweepTempCleanup({ stateDir, endingSessionId, now = new Date(), dryRun = false, max = TEMP_CLEANUP_MAX_PER_RUN, tmpRoot = tmpdir() }) {
  const result = { deleted: [], candidates: [] };
  let budget = max;
  for (const file of listSessionFiles(stateDir, endingSessionId)) {
    const data = readTempTracked(file);
    const sessionId = basename(dirname(file));
    const endingNow = sessionId === endingSessionId;
    const keep = [];
    let changed = false;
    for (const entry of data.entries) {
      if (!isDue(entry, { endingNow, endedAt: data.endedAt, now }) || budget <= 0) {
        keep.push(entry);
        continue;
      }
      budget -= 1;
      const reason = dropReason(entry, tmpRoot);
      if (dryRun) {
        if (reason === null) result.candidates.push(entry.path);
        keep.push(entry);
        continue;
      }
      if (reason === null) {
        try {
          unlinkSync(entry.path);
          appendLog(stateDir, now, 'DELETED', entry.path, `category=${entry.category}`);
          result.deleted.push(entry.path);
          changed = true;
          continue;
        } catch (error) {
          appendLog(stateDir, now, 'ERROR', entry.path, `unlink: ${error?.code ?? 'failed'}`);
          keep.push(entry);
          continue;
        }
      }
      if (reason === OTHER_TEMP_ROOT) {
        keep.push(entry);
        continue;
      }
      appendLog(stateDir, now, 'DROPPED', entry.path, reason);
      changed = true;
    }
    if (dryRun) continue;
    if (keep.length === 0) {
      removeTempTrackedFiles(file);
      continue;
    }
    const markEnded = endingNow && data.endedAt === null;
    if (changed || markEnded) {
      writeTempTracked(file, { endedAt: markEnded ? now.toISOString() : data.endedAt, entries: keep });
    }
  }
  return result;
}

/**
 * Removes the tracking row for a path in every session; the file itself stays.
 * @returns {number} rows removed
 */
export function forgetTempPath({ stateDir, filePath }) {
  const path = realpathOr(filePath);
  let removed = 0;
  for (const file of listSessionFiles(stateDir)) {
    const data = readTempTracked(file);
    const entries = data.entries.filter((entry) => entry.path !== path);
    if (entries.length === data.entries.length) continue;
    removed += data.entries.length - entries.length;
    if (entries.length === 0) removeTempTrackedFiles(file);
    else writeTempTracked(file, { endedAt: data.endedAt, entries });
  }
  return removed;
}
