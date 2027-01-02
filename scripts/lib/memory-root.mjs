/**
 * The memory location of a directory for the scripts: the project root of its memory, the .omc that holds it, the checkout identity,
 * and the egress object every memory call sends through. The location rule is memoryProjectOf in memory-project.mjs, the one the
 * TypeScript sources use as well; this module supplies the workspace anchor and the .omc of the project.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createMemoryEgress } from './memory-egress.mjs';
import { memoryProjectOf } from './memory-project.mjs';
import { memorySwitch } from './memory-switch.cjs';
import {
  anchoredOmcRootSync,
  builtWorktreePathsUrl,
  findWorkspaceRoot,
  gitTopOf,
  isSafeWorkspaceRoot,
  projectIdentifierOf,
  sessionAnchorOf,
} from './state-root.mjs';

function nativeRealpath(path) {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

// The safe workspace root above a directory, the anchor memoryProjectOf takes; null when there is none or it is not a safe place.
function workspaceRootOf(directory) {
  let dir;
  try {
    dir = realpathSync.native(resolve(directory));
  } catch {
    return null;
  }
  const marker = findWorkspaceRoot(dir);
  return marker !== null && isSafeWorkspaceRoot(marker) ? marker : null;
}

function isHomeOrFilesystemRoot(path) {
  const real = nativeRealpath(path);
  return real === nativeRealpath(homedir()) || dirname(real) === real;
}

// Projects remembered for this process, per directory, workspace and home directory. Only the project state is kept: a folder is
// cheap to find again, and a refusal caused by git may pass. Bounded; the oldest entry goes first.
const MAX_PROJECT_CACHE_SIZE = 64;
const projectCache = new Map();

// The memory project of a directory, asked of git once per process while it is a project.
function projectOf(directory) {
  const workspace = workspaceRootOf(directory);
  const key = [nativeRealpath(directory), workspace ?? '', homedir()].join('\0');
  const cached = projectCache.get(key);
  if (cached !== undefined) return cached;
  const project = memoryProjectOf(directory, workspace);
  if (project.state === 'project') {
    if (projectCache.size >= MAX_PROJECT_CACHE_SIZE) projectCache.delete(projectCache.keys().next().value);
    projectCache.set(key, project);
  }
  return project;
}

/**
 * The project root of the memory of a directory (OMC_MEMORY=1), or null when that location is refused.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {string | null} Absolute path of the project root, or null
 */
export function memoryProjectRootOf(directory) {
  const project = projectOf(directory);
  return project.state === 'refused' ? null : project.root;
}

/**
 * The checkout a directory works in, as checkoutIdentity in src/lib/memory-location.ts names it. Null when the location is refused,
 * except for a home directory or a filesystem root, which is the `.` checkout.
 *
 * @param {string} dir - Directory inside the checkout
 * @returns {string | null} The identity, or null
 */
export function checkoutIdentityOf(dir) {
  const project = projectOf(dir);
  if (project.state === 'project') return project.identity;
  if (project.state === 'folder') return '.';
  return isHomeOrFilesystemRoot(dir) ? '.' : null;
}

// The .omc of a memory project, as omcRootOf in src/lib/memory-location.ts: getOmcRoot of the project itself, so a workspace inside a
// repository keeps its own .omc. A project with no working tree and no workspace (a bare repository) keeps its own .omc, or its
// identifier under OMC_STATE_DIR: getOmcRoot would fall back to the home directory there.
async function memoryProjectOmcRoot(project) {
  const workspace = findWorkspaceRoot(project);
  if (gitTopOf(project) === null && (workspace === null || !isSafeWorkspaceRoot(workspace))) {
    return process.env.OMC_STATE_DIR ? join(process.env.OMC_STATE_DIR, await projectIdentifierOf(project)) : join(project, '.omc');
  }
  const distUrl = builtWorktreePathsUrl();
  if (distUrl) return (await import(distUrl)).getOmcRoot(project);
  return anchoredOmcRootSync(project) ?? join(project, '.omc');
}

/**
 * The .omc directory that holds the memory of a directory under OMC_MEMORY=1: the project's .omc, or <folder>/.omc for a folder
 * that is no repository. A refused location gives null.
 *
 * @param {string} directory - Directory the hook runs in
 * @returns {Promise<string | null>} Absolute path of the .omc root, or null when the location is refused
 */
export async function memoryOmcRoot(directory) {
  const project = projectOf(directory);
  if (project.state === 'refused') return null;
  if (project.state === 'folder') return join(project.root, '.omc');
  return memoryProjectOmcRoot(project.root);
}

// The state root that every folder outside git falls back to (resolveOmcStateRoot in state-root.mjs). Its event queue holds the events of all
// those folders, and no row of it names the folder it came from.
function isSharedStateRoot(omcRoot, env) {
  const shared = env.OMC_STATE_DIR ? join(env.OMC_STATE_DIR, 'non-git') : join(homedir(), '.omc');
  return resolve(omcRoot) === resolve(shared);
}

// The folder that owns the observations of a directory, and whether it is a folder outside git. A folder outside git that lies in
// CLAUDE_PROJECT_DIR, itself a folder outside git, is owned by that folder, so a session that changes into a subfolder queues its events
// where its project's observer reads them. Every other directory owns its own observations.
function observationOwnerOf(directory, env) {
  const project = projectOf(directory);
  if (project.state !== 'folder') return { dir: directory, folder: false };
  if (!env.CLAUDE_PROJECT_DIR) return { dir: project.root, folder: true };
  const owner = projectOf(env.CLAUDE_PROJECT_DIR);
  if (owner.state !== 'folder') return { dir: project.root, folder: true };
  const inside = relative(owner.root, project.root);
  const within = inside === '' || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
  return { dir: within ? owner.root : project.root, folder: true };
}

/**
 * The .omc directory that holds the observation queue (the events database) of a directory. Without OMC_MEMORY=1 it is `omcRoot`. Under
 * OMC_MEMORY=1 a folder outside git queues in its memory location, or in the memory location of CLAUDE_PROJECT_DIR when the folder lies in it
 * (observationOwnerOf). Any other directory queues in its memory location when `omcRoot` is the state root shared by all folders outside git
 * and the memory location is another directory; otherwise `omcRoot`. A refused memory location gives null: nothing is queued there.
 *
 * @param {string} directory - Directory the hook or the observer runs for
 * @param {string} omcRoot - The .omc state root of the directory (resolveOmcStateRoot)
 * @param {NodeJS.ProcessEnv} [env] - Environment the switches are read from
 * @returns {Promise<string | null>} Absolute path of the .omc directory of the queue, or null
 */
export async function observationQueueRoot(directory, omcRoot, env = process.env) {
  if (!memorySwitch('memory', env)) return omcRoot;
  const owner = observationOwnerOf(directory, env);
  const memoryRoot = await memoryOmcRoot(owner.dir);
  if (memoryRoot === null) return null;
  if (owner.folder) return memoryRoot;
  return memoryRoot !== omcRoot && isSharedStateRoot(omcRoot, env) ? memoryRoot : omcRoot;
}

/**
 * The .omc directory that holds the memory the observations of a directory are stored in under OMC_MEMORY=1: the memory location of the folder
 * that owns them (observationOwnerOf), the one observationQueueRoot queues them in.
 *
 * @param {string} directory - Directory the observer runs for
 * @param {NodeJS.ProcessEnv} [env] - Environment the switches and CLAUDE_PROJECT_DIR are read from
 * @returns {Promise<string | null>} Absolute path of the .omc directory of the store, or null when the location is refused
 */
export async function observationMemoryRoot(directory, env = process.env) {
  return memoryOmcRoot(observationOwnerOf(directory, env).dir);
}

/**
 * The egress object of a memory call made from `cwd` for the memory root `root`. Every send of the call goes through it (memory-egress.mjs).
 * Its directories are the working directory, its git top level, its session anchor, the root, and under OMC_MEMORY=1 the memory project
 * root. A location refused for a transient cause (locationUnknown) forbids the sends as well.
 *
 * @param {string} cwd - Working directory of the call
 * @param {string} root - The memory root of the session
 * @param {{ env?: NodeJS.ProcessEnv, extraDirs?: readonly string[], fetchImpl?: typeof fetch }} [options] - Environment, extra directories and fetch
 * @returns {import('./memory-egress.mjs').MemoryEgress} The egress object
 */
export function memoryEgressOf(cwd, root, options = {}) {
  const env = options.env ?? process.env;
  const project = memorySwitch('memory', env) ? projectOf(cwd) : null;
  return createMemoryEgress({
    cwd,
    gitTop: gitTopOf(cwd),
    anchor: sessionAnchorOf(cwd),
    root,
    memoryRoot: project !== null && project.state !== 'refused' ? project.root : null,
    locationUnknown: project?.state === 'refused' && project.transient,
    extraDirs: options.extraDirs,
    env: options.env,
    fetchImpl: options.fetchImpl,
  });
}
