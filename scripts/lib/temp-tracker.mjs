/**
 * Tracking and cleanup of temporary files created by tool calls (opt-in: OMC_TEMP_CLEANUP=track|clean, default off).
 *
 * Idea and category rules from hermes-agent's disk-cleanup plugin (MIT, plugins/disk-cleanup/disk_cleanup.py):
 * a file a Write call created (its response is of type create) and that matches a test or temp name is tracked; test files
 * go when their session ends, temp files after seven days. Scope is os.tmpdir() only, and never a project: the project
 * directory, a directory with a .git entry, the scratchpad and claude-* trees are excluded. The scratchpad is the
 * scratchpad_dir field of the hook input: the claude-* rule covers that directory on Unix only (Windows puts it under claude\).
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
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { withStateFileLockSync } from './atomic-write.mjs';

export const TEMP_CLEANUP_ENV = 'OMC_TEMP_CLEANUP';
export const TEMP_TRACKED_FILE = 'temp-tracked.json';
export const TEMP_CLEANUP_LOG = 'temp-cleanup.log';
export const TEMP_CLEANUP_MAX_PER_RUN = 200;
// The session lock is held for a read-modify-write of one small file. A holder that outlasts this bound makes the caller skip
// the file: a tracked row is then kept for the next sweep, and a sweep skips the file for this run.
const TEMP_LOCK_WAIT_MS = 2000;
const lockSession = (file, callback) => withStateFileLockSync(file, callback, false, 50, 2000, 3000, TEMP_LOCK_WAIT_MS);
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

const MNT_DRIVE = /^\/mnt\/[a-zA-Z](\/|$)/;

/**
 * Checks a file for tracking. Accepts a regular file (not a symlink) whose real path lies under the temp root, outside
 * any claude-* directory, outside the scratchpad, the project directory and any git project, off a /mnt/<letter> drive,
 * and whose name is a test or temp name. A given category (`test` or `temp`) replaces the name rule. A refusal names
 * the rule that failed.
 *
 * @returns {{ ok: true, hit: { category: 'test' | 'temp', path: string, inode: number, size: number } } | { ok: false, rule: string }}
 */
export function checkTempFile(filePath, { tmpRoot = tmpdir(), scratchpadDir, projectDir, category: given } = {}) {
  if (given !== undefined && given !== 'test' && given !== 'temp') return { ok: false, rule: 'bad-category' };
  if (typeof filePath !== 'string' || filePath === '') return { ok: false, rule: 'bad-path' };
  const category = given ?? categoryOf(basename(filePath));
  if (!category) return { ok: false, rule: 'name-not-temp' };
  let stat;
  let path;
  let root;
  try {
    stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) return { ok: false, rule: 'symlink' };
    if (!stat.isFile()) return { ok: false, rule: 'not-regular-file' };
    path = realpathSync(filePath);
    root = realpathSync(tmpRoot);
  } catch {
    return { ok: false, rule: 'missing' };
  }
  if (MNT_DRIVE.test(path)) return { ok: false, rule: 'mnt-drive' };
  if (!isInside(root, path)) return { ok: false, rule: 'outside-temp-root' };
  if (relative(root, path).split(sep).some((segment) => segment.startsWith('claude-'))) {
    return { ok: false, rule: 'claude-dir' };
  }
  if (scratchpadDir && isInside(realpathOr(scratchpadDir), path)) return { ok: false, rule: 'scratchpad' };
  if (projectDir && isInside(realpathOr(projectDir), path)) return { ok: false, rule: 'project-dir' };
  if (inGitTree(root, path)) return { ok: false, rule: 'git-tree' };
  return { ok: true, hit: { category, path, ...identityOf(stat) } };
}

/**
 * Classifies a file a tool call touched. Returns null when checkTempFile refuses it.
 *
 * @returns {{ category: 'test' | 'temp', path: string, inode: number, size: number } | null}
 */
export function classifyTempFile(filePath, options = {}) {
  const check = checkTempFile(filePath, options);
  return check.ok ? check.hit : null;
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

// A row's identity of its file: device, inode, birth time (undefined when the filesystem reports none; Node then gives 0), size and mtime.
function identityOf(stat) {
  return { dev: stat.dev, inode: stat.ino, birthtimeMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : undefined, size: stat.size, mtimeMs: stat.mtimeMs };
}

// Whether the file with this identity is the file a row tracks: the same inode, and the same device and birth time when the row keeps them.
function sameFile(entry, identity) {
  return entry.inode === identity.inode && (entry.dev === undefined || entry.dev === identity.dev) && (entry.birthtimeMs === undefined || entry.birthtimeMs === identity.birthtimeMs);
}

// Reads, changes and writes one session file under its lock; `change` returns true when it changed a row. A file that another
// process holds is left as it is: a row that then no longer matches its file is dropped at the sweep, not deleted.
function updateRows(file, change) {
  lockSession(file, () => {
    const data = readTempTracked(file);
    if (change(data.entries)) writeTempTracked(file, { endedAt: data.endedAt, entries: data.entries });
  });
}

// Refreshes the rows that keep a birth time after a Bash call, where the file is still the one the row tracks. A Bash call names no path, so every
// such row is checked. A row without a birth time keeps size and mtime as its identity, and a file that Bash rewrote is then dropped at the sweep.
// A replaced file (another inode, device or birth time) is never refreshed.
function refreshTempFiles(stateDir) {
  for (const file of listSessionFiles(stateDir)) {
    updateRows(file, (entries) => {
      let changed = false;
      for (const entry of entries) {
        if (entry.birthtimeMs === undefined) continue;
        let stat;
        try {
          stat = lstatSync(entry.path);
        } catch {
          continue;
        }
        if (!stat.isFile()) continue;
        const identity = identityOf(stat);
        if (!sameFile(entry, identity) || (entry.size === identity.size && entry.mtimeMs === identity.mtimeMs)) continue;
        Object.assign(entry, identity);
        changed = true;
      }
      return changed;
    });
  }
}

/**
 * Records what one PostToolUse call did to temp files: a file it created is tracked (tempPathsOfToolCall), a Bash call refreshes the rows
 * that keep a birth time (refreshTempFiles), and an Edit, MultiEdit or Write settles the mark its PreToolUse set (settleTempRewrite). Untracked
 * paths are never added here.
 */
export function trackToolCallTempFiles({ stateDir, sessionId, toolName, toolInput, toolResponse, toolUseId, scratchpadDir, projectDir, now }) {
  for (const filePath of tempPathsOfToolCall(toolName, toolInput, toolResponse)) {
    trackTempFile({ stateDir, sessionId, filePath, scratchpadDir, projectDir, now });
  }
  if (toolName === 'Bash') refreshTempFiles(stateDir);
  settleTempRewrite({ stateDir, sessionId, toolName, toolInput, toolUseId });
}

// The real path of the file an Edit, MultiEdit or Write names, when it lies under the temp root; null for any other call. One realpath and one
// prefix test, so a call outside the temp root reads no tracking state.
function rewrittenTempPath(toolName, toolInput) {
  if (toolName !== 'Edit' && toolName !== 'MultiEdit' && toolName !== 'Write') return null;
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (typeof input.file_path !== 'string' || input.file_path === '') return null;
  const path = realpathOr(input.file_path);
  return isInside(realpathOr(tmpdir()), path) ? path : null;
}

// The tag of a call's mark: its tool_use_id, or the session id when the call carries none.
function rewriteTagOf(toolUseId, sessionId) {
  return typeof toolUseId === 'string' && toolUseId !== '' ? toolUseId : sessionId;
}

/**
 * PreToolUse: an Edit, MultiEdit or Write of a tracked path whose file still matches its row gets this call's tag on the row. The tool then
 * replaces the file (a temp file and a rename, so the inode and birth time change) and the row cannot follow by identity alone; the PostToolUse of
 * the same call takes the new identity (settleTempRewrite). A file that no longer matches its row, because it was replaced before the call, gets
 * no mark and is left alone. A mark is used once: the next mark or settle on the path replaces it.
 */
export function markTempRewrite({ stateDir, sessionId, toolName, toolInput, toolUseId, tmpRoot = tmpdir() }) {
  const path = rewrittenTempPath(toolName, toolInput);
  const tag = rewriteTagOf(toolUseId, sessionId);
  if (path === null || !tag) return;
  for (const file of listSessionFiles(stateDir)) {
    updateRows(file, (entries) => {
      let changed = false;
      for (const entry of entries) {
        if (entry.path !== path) continue;
        if (dropReason(entry, tmpRoot) === null) entry.rewriteTag = tag;
        else delete entry.rewriteTag;
        changed = true;
      }
      return changed;
    });
  }
}

// PostToolUse of an Edit, MultiEdit or Write: a row whose mark carries this call's tag takes the identity of the file now on disk. Every mark on
// the path is cleared here, so a mark that no later settle of its own call consumed does not stay on the row.
function settleTempRewrite({ stateDir, sessionId, toolName, toolInput, toolUseId }) {
  const path = rewrittenTempPath(toolName, toolInput);
  if (path === null) return;
  const tag = rewriteTagOf(toolUseId, sessionId);
  for (const file of listSessionFiles(stateDir)) {
    updateRows(file, (entries) => {
      let changed = false;
      for (const entry of entries) {
        if (entry.path !== path || entry.rewriteTag === undefined) continue;
        const marked = entry.rewriteTag === tag;
        delete entry.rewriteTag;
        changed = true;
        if (!marked) continue;
        let stat;
        try {
          stat = lstatSync(path);
        } catch {
          continue;
        }
        if (stat.isFile()) Object.assign(entry, identityOf(stat));
      }
      return changed;
    });
  }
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
 * Writes the tracking row for a file a tool call created or `omc tmp track` named.
 * @returns {{ ok: true, added: boolean, refreshed: boolean, path: string } | { ok: false, rule: string }}
 */
export function recordTempFile({ stateDir, sessionId, filePath, tmpRoot, scratchpadDir, projectDir, category, now = new Date() }) {
  if (typeof sessionId !== 'string' || !SESSION_ID_ALLOWLIST.test(sessionId)) return { ok: false, rule: 'bad-session' };
  const root = realpathOr(tmpRoot ?? tmpdir());
  const check = checkTempFile(filePath, { tmpRoot: root, scratchpadDir, projectDir, category });
  if (!check.ok) return check;
  // A category named by the caller replaces the file-name rule, so the row records it for the scope check of a later sweep.
  const hit = category === undefined ? check.hit : { ...check.hit, namedCategory: true };
  const file = sessionFile(stateDir, sessionId);
  mkdirSync(dirname(file), { recursive: true });
  // The read and the write happen under the session file's lock: the parallel hooks of one turn each add a row, and an
  // unlocked read-modify-write would let the last writer drop the others.
  const locked = lockSession(file, () => {
    const data = readTempTracked(file);
    const tracked = data.entries.find((entry) => entry.path === hit.path);
    if (tracked) {
      const current = sameFile(tracked, hit) && tracked.size === hit.size && tracked.mtimeMs === hit.mtimeMs;
      if (current && tracked.category === hit.category) return { ok: true, added: false, refreshed: false, path: hit.path };
      // The path was created again or named with another category, so the row takes the identity and category of the file now on disk.
      Object.assign(tracked, hit, { trackedAt: now.toISOString(), tmpRoot: root });
      writeTempTracked(file, { endedAt: null, entries: data.entries });
      return { ok: true, added: false, refreshed: true, path: hit.path };
    }
    data.entries.push({ ...hit, trackedAt: now.toISOString(), sessionId, tmpRoot: root });
    // A session that tracks a file is live: an ended mark left by an earlier sweep no longer applies to it.
    writeTempTracked(file, { endedAt: null, entries: data.entries });
    return { ok: true, added: !tracked, refreshed: Boolean(tracked), path: hit.path };
  });
  // A holder that outlasts the lock bound refuses the row, in the same shape as the other refusals.
  return locked.acquired ? locked.value : { ok: false, rule: 'locked' };
}

/**
 * Tracks a file a tool call created. Returns true when a row was written, new or for a file created again.
 * @returns {boolean}
 */
export function trackTempFile(options) {
  const result = recordTempFile(options);
  return result.ok && (result.added || result.refreshed);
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
function dropReason(entry, tmpRoot = tmpdir()) {
  let stat;
  try {
    stat = lstatSync(entry.path);
  } catch {
    return 'missing';
  }
  if (!stat.isFile()) return 'not a regular file';
  const current = identityOf(stat);
  if (current.inode !== entry.inode) return 'inode changed';
  if (entry.dev !== undefined && current.dev !== entry.dev) return 'device changed';
  if (entry.birthtimeMs !== undefined && current.birthtimeMs !== entry.birthtimeMs) return 'birth time changed';
  // An inode number is reused on many filesystems, so a replaced file is recognised by its content metadata too.
  if (stat.size !== entry.size) return 'size changed';
  if (entry.mtimeMs !== undefined && stat.mtimeMs !== entry.mtimeMs) return 'mtime changed';
  if (realpathOr(entry.path) !== entry.path) return 'path moved';
  const hit = classifyRow(entry, tmpRoot);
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
  const hit = classifyRow(entry, entry.tmpRoot);
  return hit !== null && hit.path === entry.path && hit.category === entry.category;
}

// classifyTempFile for a tracked row: a row written with a named category keeps it instead of the file-name rule.
function classifyRow(entry, tmpRoot) {
  return classifyTempFile(entry.path, { tmpRoot, category: entry.namedCategory ? entry.category : undefined });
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
  const budget = { left: max };
  for (const file of listSessionFiles(stateDir, endingSessionId)) {
    // Read and written under the session lock, so a row that a tool call adds meanwhile is not lost. A file that another
    // process holds is left for the next sweep.
    lockSession(file, () => sweepSessionFile(file, { stateDir, endingSessionId, now, dryRun, budget, result, tmpRoot }));
  }
  return result;
}

function sweepSessionFile(file, { stateDir, endingSessionId, now, dryRun, budget, result, tmpRoot }) {
  const data = readTempTracked(file);
  const sessionId = basename(dirname(file));
  const endingNow = sessionId === endingSessionId;
  const keep = [];
  let changed = false;
  for (const entry of data.entries) {
    if (!isDue(entry, { endingNow, endedAt: data.endedAt, now }) || budget.left <= 0) {
      keep.push(entry);
      continue;
    }
    budget.left -= 1;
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
  if (dryRun) return;
  if (keep.length === 0) {
    removeTempTrackedFiles(file);
    return;
  }
  const markEnded = endingNow && data.endedAt === null;
  if (changed || markEnded) {
    writeTempTracked(file, { endedAt: markEnded ? now.toISOString() : data.endedAt, entries: keep });
  }
}

/**
 * Removes the tracking row for a path in every session; the file itself stays.
 * @returns {number} rows removed
 */
export function forgetTempPath({ stateDir, filePath }) {
  const path = realpathOr(filePath);
  let removed = 0;
  for (const file of listSessionFiles(stateDir)) {
    // Under the session lock, as the sweep. A file that another process holds keeps its row: forget again to remove it.
    const locked = lockSession(file, () => {
      const data = readTempTracked(file);
      const entries = data.entries.filter((entry) => entry.path !== path);
      if (entries.length === data.entries.length) return 0;
      if (entries.length === 0) removeTempTrackedFiles(file);
      else writeTempTracked(file, { endedAt: data.endedAt, entries });
      return data.entries.length - entries.length;
    });
    if (locked.acquired) removed += locked.value;
  }
  return removed;
}

// Directories OMC creates directly under os.tmpdir(), with the place that creates each:
// omc-jev-: scripts/lib/jev-shadow.mjs:531
// omc-ask-: scripts/run-provider-advisor.js:304
// provider-advisor-: scripts/provider/provider-advisor.cjs:345
export const TEMP_DEEP_DIR_PREFIXES = ['omc-jev-', 'omc-ask-', 'provider-advisor-'];
export const TEMP_DEEP_MAX_DIR_AGE_MS = 24 * 60 * 60 * 1000;
export const TEMP_DEEP_LARGE_BYTES = 500 * 1024 * 1024;

function isLargeFile(path) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size > TEMP_DEEP_LARGE_BYTES;
  } catch {
    return false;
  }
}

// A regular file at or below the deep threshold: no longer a deep candidate, whatever its size was when listed.
function isSmallRegularFile(path) {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && stat.size <= TEMP_DEEP_LARGE_BYTES;
  } catch {
    return false;
  }
}

/**
 * Candidates for `omc tmp deep`: directories directly under tmpRoot with an OMC prefix that are plain directories owned
 * by the current user, last modified more than 24 hours ago; and tracked regular files above TEMP_DEEP_LARGE_BYTES.
 *
 * @returns {{ dirs: string[], files: string[] }}
 */
export function listDeepCandidates({ stateDir, tmpRoot = tmpdir(), now = new Date() }) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let names = [];
  try {
    names = readdirSync(tmpRoot);
  } catch {
    // No temp root, no directories to list.
  }
  const dirs = [];
  for (const name of names) {
    if (!TEMP_DEEP_DIR_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const path = join(tmpRoot, name);
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isDirectory() || (uid !== null && stat.uid !== uid)) continue;
    if (now.getTime() - stat.mtimeMs <= TEMP_DEEP_MAX_DIR_AGE_MS) continue;
    dirs.push(path);
  }
  const files = [...new Set(listTempTracked(stateDir).map((entry) => entry.path).filter(isLargeFile))];
  return { dirs, files };
}

/**
 * The items `omc tmp deep --yes` would delete: listDeepCandidates without the tracked files that deleteDeepCandidates
 * would only drop (inode, path or size no longer matches). `omc tmp deep` without --yes lists this.
 *
 * @returns {{ dirs: string[], files: string[] }}
 */
export function previewDeepCandidates({ stateDir, tmpRoot = tmpdir(), now = new Date() }) {
  const candidates = listDeepCandidates({ stateDir, tmpRoot, now });
  const deletable = new Set();
  for (const file of listSessionFiles(stateDir)) {
    for (const entry of readTempTracked(file).entries) {
      if (dropReason(entry) === null) deletable.add(entry.path);
    }
  }
  return { dirs: candidates.dirs, files: candidates.files.filter((path) => deletable.has(path)) };
}

/**
 * Deletes what listDeepCandidates found. Each tracked file is checked again (inode, path, size) before it is unlinked;
 * a row that no longer matches is dropped without deleting. Every decision is appended to the cleanup log.
 *
 * @returns {string[]} deleted paths
 */
export function deleteDeepCandidates({ stateDir, dirs, files, now = new Date() }) {
  const deleted = [];
  for (const dir of dirs) {
    try {
      if (!lstatSync(dir).isDirectory()) continue;
      rmSync(dir, { recursive: true, force: true });
      appendLog(stateDir, now, 'DELETED', dir, 'deep=dir');
      deleted.push(dir);
    } catch (error) {
      appendLog(stateDir, now, 'ERROR', dir, `rm: ${error?.code ?? 'failed'}`);
    }
  }
  const large = new Set(files);
  for (const file of listSessionFiles(stateDir)) {
    // Read and written under the session lock, as the sweep, so a row that a tool call adds meanwhile is not lost.
    const locked = lockSession(file, () => deleteDeepRows(file, { stateDir, large, now, deleted }));
    // A file that another process holds keeps its rows, and the files they track, for a later run.
    if (!locked.acquired) appendLog(stateDir, now, 'ERROR', file, 'lock: held');
  }
  return deleted;
}

function deleteDeepRows(file, { stateDir, large, now, deleted }) {
  const data = readTempTracked(file);
  const keep = [];
  let changed = false;
  for (const entry of data.entries) {
    if (!large.has(entry.path)) {
      keep.push(entry);
      continue;
    }
    // A file that shrank below the threshold after it was listed was not deleted: its row stays with the file.
    if (isSmallRegularFile(entry.path)) {
      keep.push(entry);
      continue;
    }
    const reason = dropReason(entry);
    if (reason === OTHER_TEMP_ROOT) {
      keep.push(entry);
      continue;
    }
    if (reason !== null) {
      appendLog(stateDir, now, 'DROPPED', entry.path, reason);
      changed = true;
      continue;
    }
    if (!isLargeFile(entry.path)) {
      keep.push(entry);
      continue;
    }
    try {
      unlinkSync(entry.path);
      appendLog(stateDir, now, 'DELETED', entry.path, 'deep=file');
      deleted.push(entry.path);
      changed = true;
    } catch (error) {
      appendLog(stateDir, now, 'ERROR', entry.path, `unlink: ${error?.code ?? 'failed'}`);
      keep.push(entry);
    }
  }
  if (changed) writeTempTracked(file, { endedAt: data.endedAt, entries: keep });
}
