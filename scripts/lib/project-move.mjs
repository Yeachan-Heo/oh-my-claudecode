// Notices a project folder that was renamed or moved. Claude Code files its memory by the folder path, so after a move the memory
// stays under the old path. This module keeps the last path of each project and proposes the old places that still hold data. It
// copies and deletes nothing in the project memory: `omc memory relocate` does that after the user agrees. Off unless OMC_PROJECT_MOVE=1.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { unsafeCheckpointRoot, gitRoot } from './auto-checkpoint-switch.mjs';
import { movedProjectName, realPathOf } from './auto-memory-store.mjs';
import { getGlobalOmcStatePath } from './global-state-root.mjs';
import { nativeMemoryDir } from './native-memory-dir.mjs';
import { withStateFileLockSync } from './state-lock.mjs';
import { findWorkspaceRoot } from './state-root.mjs';

const VERSION = 1;
const GLOBAL_FILE = 'project-paths.json';
const GIT_FILE = 'omc-project-path.json';
const MAX_PROJECTS = 500;

const projectMoveOn = (env) => env.OMC_PROJECT_MOVE === '1';

// The key of a folder across renames: its inode and its birth time. Without a birth time the folder cannot be told apart from a
// removed one that had the same inode number, so it has no key.
export function folderKey(stats) {
  if (!stats.birthtimeNs) return null;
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

// The place a project has now. omcRoot is kept only for a git checkout with OMC_STATE_DIR: its state is named after the folder.
function placeOf(loc, omcRoot, env) {
  const path = realPathOf(loc.root);
  const memoryDir = nativeMemoryDir(path, env);
  if (loc.git) return { path, memoryDir, omcRoot: env.OMC_STATE_DIR ? omcRoot : null, projectMemory: null };
  const projectMemory = findWorkspaceRoot(path, env) === null ? projectMemoryFileOf(omcRoot, path) : null;
  return { path, memoryDir, omcRoot: null, projectMemory };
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

// Reads and changes the record under its lock. A lock that is not taken yields undefined.
function inLock(loc, change) {
  mkdirSync(dirname(loc.file), { recursive: true });
  return withStateFileLockSync(loc.file, change).value;
}

const freshRecord = (place) => ({ version: VERSION, current: place, sources: [], dismissed: [] });

// The project moved: its old place becomes a source (once per path), and the new place is the current one.
function movedRecord(record, place) {
  const old = record.current;
  const sources = record.sources.some((source) => source.path === old.path) ? record.sources : [...record.sources, old];
  return { ...record, current: place, sources: sources.filter((source) => source.path !== place.path) };
}

const paired = (dismissed, a, b) => dismissed.some((pair) => (pair.a === a && pair.b === b) || (pair.a === b && pair.b === a));

// The count of memory files a source keeps in a memory folder other than the current one.
function memoryFilesOf(source, place) {
  if (!source.memoryDir || source.memoryDir === place.memoryDir) return 0;
  try {
    return readdirSync(source.memoryDir, { withFileTypes: true }).filter((entry) => entry.isFile() && entry.name.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

// A source has data when it keeps memory files, an OMC state folder of its own, a project memory file, or an auto memory store.
function hasData(source, place, omcRoot) {
  if (memoryFilesOf(source, place) > 0) return true;
  if (source.omcRoot && source.omcRoot !== place.omcRoot && isDirectory(source.omcRoot)) return true;
  if (source.projectMemory && source.projectMemory !== place.projectMemory && isFile(source.projectMemory)) return true;
  return isDirectory(join(source.omcRoot ?? omcRoot, 'auto-memory', movedProjectName(source.path)));
}

function isProposed(source, record, place, omcRoot) {
  // A folder that now holds another project is not a move.
  if (isDirectory(source.path) && realPathOf(source.path) !== place.path) return false;
  if (paired(record.dismissed, source.path, place.path)) return false;
  return hasData(source, place, omcRoot);
}

function proposalOf(record, place, omcRoot) {
  const sources = record.sources.filter((source) => isProposed(source, record, place, omcRoot));
  if (sources.length === 0) return null;
  return {
    to: place,
    sources,
    memoryFiles: sources.reduce((count, source) => count + memoryFilesOf(source, place), 0),
  };
}

/**
 * Checks whether the project of `directory` moved since the last check. Returns the proposal { to, sources, memoryFiles } or null.
 * The record is updated when the project moved; the proposal is returned again on every check until settleProjectMove runs.
 * Failures return null: a notice that cannot be checked is not shown.
 */
export function checkProjectMove({ directory, omcRoot, env = process.env }) {
  if (!projectMoveOn(env)) return null;
  try {
    const loc = locate(directory, env);
    if (loc === null) return null;
    const place = placeOf(loc, omcRoot, env);
    return inLock(loc, () => {
      let record = loadRecord(loc);
      if (record === null) {
        saveRecord(loc, freshRecord(place));
        return null;
      }
      if (record.current.path !== place.path) {
        // The old path is still a folder of its own: this one is a copy, so it starts with an empty record.
        if (existsSync(record.current.path) && realPathOf(record.current.path) !== place.path) {
          saveRecord(loc, freshRecord(place));
          return null;
        }
        record = movedRecord(record, place);
        saveRecord(loc, record);
      }
      return proposalOf(record, place, omcRoot);
    }) ?? null;
  } catch {
    return null;
  }
}

/**
 * Records the answer to a proposal. 'relocated' clears the sources once their memory was copied; 'dismissed' keeps them and adds a
 * pair per source, so the same move is not proposed again in either direction.
 */
export function settleProjectMove({ directory, omcRoot, env = process.env, mode }) {
  if (mode !== 'relocated' && mode !== 'dismissed') throw new Error(`Unknown project move mode: ${mode}`);
  if (!projectMoveOn(env)) return;
  const loc = locate(directory, env);
  if (loc === null) return;
  const place = placeOf(loc, omcRoot, env);
  inLock(loc, () => {
    const record = loadRecord(loc);
    if (record === null) return;
    if (mode === 'relocated') {
      saveRecord(loc, { ...record, sources: [] });
      return;
    }
    const dismissed = [...record.dismissed];
    for (const source of record.sources) {
      if (!paired(dismissed, source.path, place.path)) dismissed.push({ a: source.path, b: place.path });
    }
    saveRecord(loc, { ...record, dismissed });
  });
}
