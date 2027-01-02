/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * The project itself is decided by memoryProjectOf in scripts/lib/memory-project.mjs, the one rule the standalone scripts share
 * with this resolver. This module adds the .omc directory of the project, the shared ~/.omc note (sharedLegacy), and a cache of
 * the projects it located. A linked worktree belongs to the main worktree of its repository, so its memory is not lost with
 * `git worktree remove`; a submodule belongs to the same path inside the main worktree of its superproject. Outside them a
 * directory belongs to itself. The shared ~/.omc is never a project's memory: it is reported as sharedLegacy so callers can
 * show it. A home directory or a filesystem root is never a project, so a memory location there is refused.
 */

import { existsSync, lstatSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { readRegularFile } from '../../scripts/lib/regular-file.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { isHomeOrFilesystemRoot, memoryProjectOf } from '../../scripts/lib/memory-project.mjs';
import {
  WORKSPACE_MARKER,
  findWorkspaceRoot,
  folderProjectMemoryPath,
  getGitTopLevel,
  getOmcRoot,
  getProjectIdentifier,
  getProjectOmcDir,
  isSensitiveStateLocation,
} from './worktree-paths.js';
import { trustedDirectory } from './trusted-directory.js';

export { isHomeOrFilesystemRoot };

export type MemoryLocation =
  | { ok: true; projectRoot: string; omcRoot: string; sharedLegacy: string | null }
  | { ok: false; reason: string; transient: boolean };

/**
 * A location before sharedLegacy is added: the project root and its .omc, or the reason it is refused. `cacheable` is set for a
 * project only: a folder is cheap to find again, and a refusal caused by git may pass.
 */
type Located =
  | { ok: true; projectRoot: string; omcRoot: string; cacheable: boolean }
  | { ok: false; reason: string; transient: boolean };

// Remembered projects, per directory and OMC_STATE_DIR (and the other environment that changes the answer). Bounded; the
// oldest entry goes first.
const MAX_LOCATION_CACHE_SIZE = 64;
const locationCache = new Map<string, { signature: string; located: Located }>();

/** Realpath of a path that exists, or the resolved path otherwise. */
function canonical(path: string): string {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

/** The safe workspace root of a directory, or null: a workspace marker in a sensitive place anchors nothing. */
function workspaceOf(dir: string, env: NodeJS.ProcessEnv): string | null {
  const marker = findWorkspaceRoot(canonical(dir), env);
  return marker !== null && !isSensitiveStateLocation(marker) ? marker : null;
}

/**
 * The memory location of a directory. The project is the workspace root or the git top level when that is a real
 * project; a git top level that is the home directory (for example a dotfiles repository) does not make every folder
 * under it one project, so the directory itself is used then.
 */
export function resolveMemoryLocation(dir: string, env: NodeJS.ProcessEnv = process.env): MemoryLocation {
  const key = [resolve(dir), env.OMC_STATE_DIR ?? '', env.OMC_DISABLE_MULTIREPO ?? '', homedir()].join('\0');
  const signature = locationSignature(dir);
  const cached = locationCache.get(key);
  let located: Located;
  if (cached !== undefined && cached.signature === signature) {
    located = cached.located;
  } else {
    located = locate(dir, env);
    locationCache.delete(key);
    if (located.ok && located.cacheable) {
      if (locationCache.size >= MAX_LOCATION_CACHE_SIZE) {
        const oldest = locationCache.keys().next().value;
        if (oldest !== undefined) locationCache.delete(oldest);
      }
      locationCache.set(key, { signature, located });
    }
  }
  return located.ok
    ? finish(located.projectRoot, located.omcRoot)
    : { ok: false, reason: located.reason, transient: located.transient };
}

/** The location of a directory, computed without the cache. */
function locate(dir: string, env: NodeJS.ProcessEnv): Located {
  const project = memoryProjectOf(dir, workspaceOf(dir, env));
  if (project.state === 'refused') return { ok: false, reason: project.reason, transient: project.transient };
  if (project.state === 'folder') {
    return { ok: true, projectRoot: project.root, omcRoot: getProjectOmcDir(project.root), cacheable: false };
  }
  return { ok: true, projectRoot: project.root, omcRoot: omcRootOf(project.root, env), cacheable: true };
}

/**
 * What a remembered location depends on: the `.git` entry and the workspace marker of the directory and of every folder above
 * it. A `.git` that appears, disappears or changes (its text, and whether the git directory it names still exists) makes
 * the location be computed again.
 */
function locationSignature(dir: string): string {
  const parts: string[] = [];
  let cursor = canonical(dir);
  for (;;) {
    parts.push(entrySignature(join(cursor, '.git')), entrySignature(join(cursor, WORKSPACE_MARKER)));
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return parts.join('\n');
}

function entrySignature(path: string): string {
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return `${path}:absent`;
    const info = [path, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    if (!stat.isFile()) return info;
    const text = readRegularFile(path);
    const target = /^\s*gitdir:\s*(.+?)\s*$/im.exec(text)?.[1];
    if (target === undefined) return `${info}:${text}`;
    return `${info}:${text}:${existsSync(resolve(dirname(path), target))}`;
  } catch {
    return `${path}:unreadable`;
  }
}

/**
 * The .omc of a project. getOmcRoot climbs to the working tree, and a bare repository has none: outside a workspace it would fall
 * back to the home directory, or to `non-git` under OMC_STATE_DIR. Such a project keeps its own .omc, or its identifier under
 * OMC_STATE_DIR. A workspace marker in a sensitive place anchors nothing, as in getOmcRoot, so it does not count here either.
 */
function omcRootOf(project: string, env: NodeJS.ProcessEnv): string {
  const marker = findWorkspaceRoot(project, env);
  const workspace = marker !== null && !isSensitiveStateLocation(marker) ? marker : null;
  if (workspace !== null || getGitTopLevel(project) !== null) return getOmcRoot(project, env);
  return env.OMC_STATE_DIR ? join(env.OMC_STATE_DIR, getProjectIdentifier(project, env)) : getProjectOmcDir(project);
}

/**
 * The identity of a checkout, which names its per-checkout state (see identityOf in memory-project.mjs): `.` for the main
 * worktree and outside git, `worktrees/<name>` for a linked worktree, and the identity of the outermost superproject for a
 * submodule. A checkout other than the project root's own is prefixed with its path from that root, as `a:.`.
 * Null when the directory is in git and git cannot say, or its memory root is refused: callers write nothing then. A home
 * directory or a filesystem root names `.`, as it did before it was refused as a project.
 */
export function checkoutIdentity(dir: string): string | null {
  const project = memoryProjectOf(dir, workspaceOf(dir, process.env));
  if (project.state !== 'refused') return project.identity;
  return isHomeOrFilesystemRoot(dir) ? '.' : null;
}

/**
 * The per-folder project memory file that a folder outside git with no workspace marker kept before OMC_MEMORY=1 (see
 * folderProjectMemoryPath). Null for any other root, and when that file does not exist.
 */
export function legacyProjectMemoryPath(root: string): string | null {
  if (getGitTopLevel(root) !== null || findWorkspaceRoot(root) !== null) return null;
  const path = folderProjectMemoryPath(root);
  return existsSync(path) ? path : null;
}

/**
 * The .omc directory that holds the memory of a root. With OMC_MEMORY=1 it is the omcRoot of the memory location, and a refused
 * location throws with its reason. Without the switch it is getOmcRoot, as before.
 */
export function memoryStateRoot(root: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!memorySwitch('memory', env)) return getOmcRoot(root, env);
  const location = resolveMemoryLocation(root, env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.omcRoot;
}

/** A directory in no project: its kind, and its real path, which is the directory the library's blacklist of that folder comes from. */
export interface NoProject {
  kind: 'home' | 'folder';
  dir: string;
}

export const NO_PROJECT_REASON: Record<NoProject['kind'], string> = {
  home: 'the directory is the home directory or a filesystem root, which is in no project',
  folder: 'the directory is outside git and has no workspace, so the entry goes to the library; its own memory is searched, and scope project saves there',
};

/**
 * The kind and the real path of a directory in no project, or null when it is in a project. Only with OMC_MEMORY=1 is a directory in no
 * project: without the switch every directory keeps its project as before. A missing directory is null here; the resolver refuses it with
 * its own message.
 */
export function noProjectOf(workingDirectory: string | undefined): NoProject | null {
  if (!memorySwitch('memory', process.env)) return null;
  let dir: string;
  try {
    dir = realpathSync.native(resolve(workingDirectory ?? trustedDirectory()));
  } catch {
    return null;
  }
  const located = memoryProjectOf(dir, workspaceOf(dir, process.env));
  if (located.state === 'folder') return { kind: 'folder', dir };
  if (located.state === 'refused' && isHomeOrFilesystemRoot(dir)) return { kind: 'home', dir };
  return null;
}

function finish(projectRoot: string, omcRoot: string): MemoryLocation {
  const legacy = getProjectOmcDir(homedir());
  const sharedLegacy = legacy !== omcRoot && existsSync(legacy) && statSync(legacy).isDirectory() ? legacy : null;
  return { ok: true, projectRoot, omcRoot, sharedLegacy };
}
