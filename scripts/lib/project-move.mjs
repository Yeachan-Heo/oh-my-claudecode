// Notices a project folder that was renamed or moved. Claude Code files its memory by the folder path, so after a move the memory
// stays under the old path. This module keeps the last path of each project and proposes the old places that still hold data. It
// copies and deletes nothing in the project memory: `omc memory relocate` does that after the user agrees. Off unless OMC_PROJECT_MOVE=1.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { unsafeCheckpointRoot, gitRoot } from './auto-checkpoint-switch.mjs';
import { getClaudeConfigDir } from './config-dir.mjs';
import { encodeProjectPath } from './encode-project-path.mjs';
import { movedProjectName, realPathOf } from './auto-memory-store.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { nativeMemoryDir } from './native-memory-dir.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { findWorkspaceRoot } from './state-root.mjs';
import { memorySwitch } from './memory-switch.cjs';

const VERSION = 1;
const GLOBAL_FILE = 'project-paths.json';
const GIT_FILE = 'omc-project-path.json';
const MAX_PROJECTS = 500;

const projectMoveOn = (env) => env.OMC_PROJECT_MOVE === '1';

// The key of a folder across renames: its inode and its birth time. Without a birth time the folder cannot be told apart from a
// removed one that had the same inode number, so it has no key. Some systems report the change time as the birth time. A change
// time newer than the modification time means the folder was renamed or re-permissioned since its last content change, so the birth
// time reported that way is not the real one and gives no key either.
export function folderKey(stats) {
  if (!stats.birthtimeNs) return null;
  if (stats.birthtimeNs === stats.ctimeNs && stats.mtimeNs < stats.ctimeNs) return null;
  return `${stats.ino}:${stats.birthtimeNs}`;
}

function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The real path of a folder that may not exist: the realpath of its nearest existing ancestor, then the rest of the text.
function realPathNearest(path) {
  const full = resolve(path);
  let existing = full;
  const rest = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  try {
    return join(realpathSync(existing), ...rest);
  } catch {
    return full;
  }
}

// Where the record of the project lives, or null when the project is not checked: a linked worktree or submodule (its memory
// depends on the main checkout), or a folder outside git that has no key. A git checkout keeps the record in its .git folder;
// outside git it is one entry of the global state, keyed by folderKey.
function locate(directory, env) {
  const repo = gitRoot(directory);
  if (repo !== null) {
    const gitDir = join(repo, '.git');
    if (!isDirectory(gitDir)) return null;
    return { root: repo, file: join(gitDir, GIT_FILE), key: null, git: true };
  }
  const root = resolve(env.CLAUDE_PROJECT_DIR || directory);
  if (unsafeCheckpointRoot(root)) return null;
  let key;
  try {
    key = folderKey(statSync(root, { bigint: true }));
  } catch {
    return null;
  }
  if (key === null) return null;
  return { root, file: getGlobalOmcStatePath(GLOBAL_FILE), key, git: false };
}

// The OMC project memory file of a folder outside git: <omcRoot>/project-memory/<name>-<hash>.json, as in worktree-paths.ts.
function projectMemoryFileOf(omcRoot, realRoot) {
  const hash = createHash('sha256').update(realRoot).digest('hex').slice(0, 16);
  const name = basename(realRoot).replace(/[^A-Za-z0-9_-]/g, '_') || 'root';
  return join(omcRoot, 'project-memory', `${name}-${hash}.json`);
}

// The Claude Code memory folder of a path, from its text and the config directory only. A path that may be gone has no switch or
// repository of its own to ask: the settings and the .git folders above it belong to whatever stands there now.
function memoryDirOfText(path) {
  return join(getClaudeConfigDir(), 'projects', encodeProjectPath(path), 'memory');
}

// The place of a folder with a known kind, and its memory folder. omcRoot is kept only for a git checkout with OMC_STATE_DIR: its state
// is named after the folder.
function placeAt(path, git, omcRoot, env, memoryDir) {
  if (git) return { path, memoryDir, omcRoot: env.OMC_STATE_DIR ? omcRoot : null, projectMemory: null };
  const projectMemory = findWorkspaceRoot(path, env) === null ? projectMemoryFileOf(omcRoot, path) : null;
  return { path, memoryDir, omcRoot: null, projectMemory };
}

/**
 * The place of an old path of the project, which may not exist yet or any more, or be a link to the new folder. Only its parent folder
 * is resolved: the last name stays as text, so a link at the old path is still the old path. `omcRoot` is the OMC state root of that
 * folder, passed in because the state root can only be resolved asynchronously. `git` is the kind of the folder as the caller knows it
 * (a renamed checkout no longer has a .git folder at its old path); without it the kind is read from the path. The memory folder comes
 * from the text of the path (memoryDirOfText), whatever the auto memory switches say.
 */
export function placeOf(path, { omcRoot, env = process.env, git = gitRoot(path) !== null }) {
  const full = resolve(path);
  const at = join(realPathNearest(dirname(full)), basename(full));
  return placeAt(at, git, omcRoot, env, memoryDirOfText(at));
}

const isPlace = (value) => value !== null && typeof value === 'object' && typeof value.path === 'string';
const isRecord = (value) => value?.version === VERSION && isPlace(value.current) && Array.isArray(value.sources) && Array.isArray(value.dismissed);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function loadRecord(loc) {
  const data = readJson(loc.file);
  if (loc.git) return isRecord(data) ? data : null;
  const entry = data?.version === VERSION ? data.projects?.[loc.key] : undefined;
  return isRecord(entry?.record) ? entry.record : null;
}

function saveRecord(loc, record) {
  if (loc.git) {
    atomicWriteFileSync(loc.file, `${JSON.stringify(record, null, 2)}\n`);
    return;
  }
  const data = readJson(loc.file);
  const projects = data?.version === VERSION && data.projects && typeof data.projects === 'object' ? { ...data.projects } : {};
  projects[loc.key] = { at: Date.now(), record };
  const kept = Object.entries(projects)
    .sort(([, a], [, b]) => (b?.at ?? 0) - (a?.at ?? 0))
    .slice(0, MAX_PROJECTS);
  atomicWriteFileSync(loc.file, `${JSON.stringify({ version: VERSION, projects: Object.fromEntries(kept) }, null, 2)}\n`);
}

// Reads and changes the record under its lock. A lock that is not taken is an error, so a caller never reports a write that did not happen.
function inLock(loc, change) {
  mkdirSync(dirname(loc.file), { recursive: true });
  const result = withStateFileLockSync(loc.file, change);
  if (!result.acquired) throw new Error(`Project move record is locked: ${loc.file}`);
  return result.value;
}

const freshRecord = (place) => ({ version: VERSION, current: place, sources: [], dismissed: [] });

// The project moved: its old place becomes a source (once per path), and the new place is the current one.
function movedRecord(record, place) {
  const old = record.current;
  const sources = record.sources.some((source) => source.path === old.path) ? record.sources : [...record.sources, old];
  return { ...record, current: place, sources: sources.filter((source) => source.path !== place.path) };
}

// The memory folder of the current place: the one now, unless it does not exist while the recorded folder holds memory files.
function memoryDirNow(recorded, now) {
  if (now === null) return recorded;
  if (recorded !== null && !existsSync(now) && mdFilesIn(recorded) > 0) return recorded;
  return now;
}

// The same folder: the current place takes the new values, but a value the place does not know (null) keeps the recorded one.
function refreshedCurrent(current, place) {
  return {
    path: place.path,
    memoryDir: memoryDirNow(current.memoryDir, place.memoryDir),
    omcRoot: place.omcRoot ?? current.omcRoot,
    projectMemory: place.projectMemory ?? current.projectMemory,
  };
}

const paired = (dismissed, a, b) => dismissed.some((pair) => (pair.a === a && pair.b === b) || (pair.a === b && pair.b === a));

// The count of memory files (*.md) in a folder; 0 when it cannot be read.
function mdFilesIn(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

// The count of memory files a source keeps in a memory folder other than the current one.
function memoryFilesOf(source, place) {
  if (!source.memoryDir || source.memoryDir === place.memoryDir) return 0;
  return mdFilesIn(source.memoryDir);
}

// A source has data when it keeps memory files, an OMC state folder of its own, a project memory file, or an auto memory store.
function hasData(source, place, omcRoot, env) {
  if (memoryFilesOf(source, place) > 0) return true;
  if (source.omcRoot && source.omcRoot !== place.omcRoot && isDirectory(source.omcRoot)) return true;
  if (source.projectMemory && source.projectMemory !== place.projectMemory && isFile(source.projectMemory)) return true;
  // The store of a moved folder moves with it: it sits under the current folder, named by the old path.
  const store = source.omcRoot ?? memoryOmcRootOfFolder(place.path, env) ?? omcRoot;
  return isDirectory(join(store, 'auto-memory', movedProjectName(source.path)));
}

// Under OMC_MEMORY=1 a folder outside git and outside a workspace keeps its memory store in <folder>/.omc (memoryOmcRoot in
// memory-root.mjs). Null otherwise: a repository's store is named by the state root the caller passes.
function memoryOmcRootOfFolder(path, env) {
  if (!memorySwitch('memory', env) || gitRoot(path) !== null || findWorkspaceRoot(path, env) !== null) return null;
  return join(path, '.omc');
}

function isProposed(source, record, place, omcRoot, env) {
  // A folder that now holds another project is not a move.
  if (isDirectory(source.path) && realPathOf(source.path) !== place.path) return false;
  if (paired(record.dismissed, source.path, place.path)) return false;
  return hasData(source, place, omcRoot, env);
}

function proposalOf(record, place, omcRoot, env) {
  const sources = record.sources.filter((source) => isProposed(source, record, place, omcRoot, env));
  if (sources.length === 0) return null;
  return {
    to: place,
    sources,
    memoryFiles: sources.reduce((count, source) => count + memoryFilesOf(source, place), 0),
  };
}

// The record the project has now and the proposal for it. Pure: nothing is written here.
function advance(record, place, omcRoot, env) {
  if (record === null) return { next: freshRecord(place), proposal: null };
  if (record.current.path !== place.path) {
    // The old path is still a folder of its own: this one is a copy, so it starts with an empty record.
    if (existsSync(record.current.path) && realPathOf(record.current.path) !== place.path) return { next: freshRecord(place), proposal: null };
    const next = movedRecord(record, place);
    return { next, proposal: proposalOf(next, place, omcRoot, env) };
  }
  const next = { ...record, current: refreshedCurrent(record.current, place) };
  return { next, proposal: proposalOf(next, place, omcRoot, env) };
}

/**
 * Checks whether the project of `directory` moved since the last check. Returns the proposal { to, sources, memoryFiles } or null.
 * The record is updated when the project moved; the proposal is returned again on every check until settleProjectMove runs.
 * With readOnly, nothing is locked, created or written, and the proposal is the one a writing check would return for the same state.
 * Failures return null: a notice that cannot be checked is not shown.
 */
export function checkProjectMove({ directory, omcRoot, env = process.env, readOnly = false }) {
  if (!projectMoveOn(env)) return null;
  try {
    const loc = locate(directory, env);
    if (loc === null) return null;
    const current = realPathNearest(loc.root);
    const place = placeAt(current, loc.git, omcRoot, env, nativeMemoryDir(current, env));
    if (readOnly) return advance(loadRecord(loc), place, omcRoot, env).proposal;
    return inLock(loc, () => {
      const record = loadRecord(loc);
      const { next, proposal } = advance(record, place, omcRoot, env);
      if (JSON.stringify(next) !== JSON.stringify(record)) saveRecord(loc, next);
      return proposal;
    }) ?? null;
  } catch {
    return null;
  }
}

/**
 * Records the answer to a proposal of the project at `root` and returns whether a source was settled. 'relocated' removes the settled
 * sources; 'dismissed' keeps them and adds a pair per source, so the same move is not proposed again in either direction.
 * `from` limits the settlement to the source with that path. Returns false, and writes nothing, when there is no record or no matching
 * source. Works on an existing record whatever OMC_PROJECT_MOVE is. Throws when the record lock is not taken.
 * `sessionId` is accepted for the callers that pass it; the record is kept per project, not per session.
 */
export function settleProjectMove(root, sessionId, outcome, options = {}) {
  if (outcome !== 'relocated' && outcome !== 'dismissed') throw new Error(`Unknown project move outcome: ${outcome}`);
  const { from, env = process.env } = options;
  const loc = locate(root, env);
  if (loc === null) return false;
  const path = realPathNearest(loc.root);
  return inLock(loc, () => {
    const record = loadRecord(loc);
    if (record === null) return false;
    const targets = record.sources.filter((source) => from === undefined || source.path === from);
    if (targets.length === 0) return false;
    if (outcome === 'relocated') {
      saveRecord(loc, { ...record, sources: record.sources.filter((source) => !targets.includes(source)) });
      return true;
    }
    const dismissed = [...record.dismissed];
    for (const source of targets) {
      if (!paired(dismissed, source.path, path)) dismissed.push({ a: source.path, b: path });
    }
    saveRecord(loc, { ...record, dismissed });
    return true;
  });
}
