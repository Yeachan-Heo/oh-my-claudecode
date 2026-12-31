/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * Inside a git repository or a workspace the memory belongs to that root. A linked worktree belongs to the main
 * worktree of its repository, so its memory is not lost with `git worktree remove`; the link must agree both ways, and a
 * linked worktree whose main worktree git cannot name (a --separate-git-dir repository without core.worktree) is refused.
 * A bare repository, or a container whose `.git` names one, is its own project: that is where its linked worktrees resolve
 * to. A submodule belongs to the same path inside the main worktree of its superproject, so a linked worktree of the
 * superproject shares the memory of the main one. Outside them a directory belongs to itself. The shared ~/.omc is never a
 * project's memory: it is reported as sharedLegacy so callers can show it. A home directory or a filesystem root is never a
 * project, so a memory location there is refused.
 */

import { execFileSync } from 'child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import { readRegularFile } from '../../scripts/lib/regular-file.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import {
  WORKSPACE_MARKER,
  findGitMetadataDir,
  findWorkspaceRoot,
  folderProjectMemoryPath,
  getGitTopLevel,
  getOmcRoot,
  getProjectIdentifier,
  getProjectOmcDir,
  isSensitiveStateLocation,
  resolveSuperprojectRoot,
} from './worktree-paths.js';

export type MemoryLocation =
  | { ok: true; projectRoot: string; omcRoot: string; sharedLegacy: string | null }
  | { ok: false; reason: string };

/** A location before sharedLegacy is added: the project root and its .omc, or the reason it is refused. */
type Located = { ok: true; projectRoot: string; omcRoot: string } | { ok: false; reason: string };

/** The memory root of a checkout, or the reason it cannot be named (the reason completes "<dir>: ..."). */
type SharedRoot = { root: string } | { reason: string };

// The limit on every git call that decides a memory location. The hooks and the tools use the same limit, so they agree.
const GIT_TIMEOUT_MS = 5000;

// Remembered locations, per directory and OMC_STATE_DIR (and the other environment that changes the answer). Bounded; the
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

export function isHomeOrFilesystemRoot(path: string): boolean {
  const canonicalPath = canonical(path);
  return canonicalPath === canonical(homedir()) || dirname(canonicalPath) === canonicalPath;
}

/** The stdout of a git call run in `cwd`, or null when git fails or cannot be spawned. */
function gitOutput(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    });
  } catch {
    return null;
  }
}

/** The git directory and the common directory of the checkout at `cwd`, as absolute paths; null when git cannot say. */
function gitDirsOf(cwd: string): { gitPath: string; commonPath: string } | null {
  const output = gitOutput(cwd, ['rev-parse', '--git-dir', '--git-common-dir']);
  if (output === null) return null;
  const [gitDir, commonDir] = output.split(/\r?\n/, 2);
  if (gitDir === undefined || commonDir === undefined) return null;
  return { gitPath: resolve(cwd, gitDir), commonPath: resolve(cwd, commonDir) };
}

/** True when the git directory is a bare repository (it has no working tree). */
function isBareGitDir(gitDir: string, cwd: string): boolean {
  return gitOutput(cwd, ['--git-dir', gitDir, 'rev-parse', '--is-bare-repository'])?.trim() === 'true';
}

/**
 * The bare repository a directory is, or the bare repository its `.git` file names (a container, for example `project/.git`
 * with `gitdir: ./.bare`), also when the directory lies inside the container. Git answers from the directory and from above
 * it. Null when git says it is not a bare repository, or cannot say.
 */
function bareRepositoryOf(directory: string): string | null {
  const [isBare, gitDir] = gitOutput(directory, ['rev-parse', '--is-bare-repository', '--git-dir'])?.split(/\r?\n/, 2) ?? [];
  if (isBare !== 'true' || !gitDir) return null;
  return canonical(resolve(directory, gitDir));
}

/**
 * The git directory a `.git` file names, canonical, when git resolves that file's `gitdir:` line; null otherwise. A linked
 * worktree's administrative directory names its `.git` back with a `gitdir` file.
 */
function backPointerOf(gitPath: string): string | null {
  try {
    return canonical(resolve(gitPath, readRegularFile(join(gitPath, 'gitdir')).trim()));
  } catch {
    return null;
  }
}

/**
 * The main checkout of a linked worktree's repository: core.worktree of the common directory, or the directory above it when the
 * common directory is named `.git`. It counts only when git run there resolves its git directory to the common directory, so
 * a --separate-git-dir repository without core.worktree has none. Null otherwise.
 */
function mainCheckoutOf(commonPath: string, anchor: string): string | null {
  const configured = gitOutput(anchor, ['--git-dir', commonPath, 'config', '--get', 'core.worktree'])?.trim();
  const candidate = configured
    ? resolve(commonPath, configured)
    : basename(commonPath) === '.git' ? dirname(commonPath) : null;
  if (candidate === null || !existsSync(candidate)) return null;
  const main = canonical(candidate);
  const gitDir = gitOutput(main, ['rev-parse', '--git-dir'])?.trim();
  return gitDir && canonical(resolve(main, gitDir)) === canonical(commonPath) ? main : null;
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
    if (locationCache.size >= MAX_LOCATION_CACHE_SIZE) {
      const oldest = locationCache.keys().next().value;
      if (oldest !== undefined) locationCache.delete(oldest);
    }
    locationCache.set(key, { signature, located });
  }
  return located.ok ? finish(located.projectRoot, located.omcRoot) : located;
}

/** The location of a directory, computed without the cache. */
function locate(dir: string, env: NodeJS.ProcessEnv): Located {
  let directory: string;
  try {
    directory = canonical(dir);
    if (!statSync(directory).isDirectory()) {
      return { ok: false, reason: `${dir} is not a directory` };
    }
  } catch {
    return { ok: false, reason: `${dir} cannot be read` };
  }

  const marker = findWorkspaceRoot(directory, env);
  const anchor = marker !== null && !isSensitiveStateLocation(marker) ? marker : getGitTopLevel(directory);
  let project: string | null = null;
  if (anchor !== null) {
    const shared = sharedRootOf(anchor);
    if ('reason' in shared) return { ok: false, reason: `${dir}: ${shared.reason}` };
    if (!isHomeOrFilesystemRoot(shared.root)) project = shared.root;
  }

  if (project === null) {
    // A bare repository has no git top level, so it is its own project; without a repository above it, it is not a folder.
    const bare = anchor === null ? bareRepositoryOf(directory) : null;
    if (bare !== null) return { ok: true, projectRoot: bare, omcRoot: omcRootOf(bare, env) };
    if (isHomeOrFilesystemRoot(directory)) {
      return { ok: false, reason: `${dir} is a home directory or a filesystem root, not a project` };
    }
    return { ok: true, projectRoot: directory, omcRoot: getProjectOmcDir(directory) };
  }
  return { ok: true, projectRoot: project, omcRoot: omcRootOf(project, env) };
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
 * The root that holds the memory of a git anchor. A main worktree stands for itself, and a repository whose git directory is
 * its main worktree's `.git` (or a bare repository) belongs to the directory above it. A submodule belongs to its place in the
 * main worktree of its superproject. A linked worktree belongs to its main worktree, and only when its `.git` and the
 * worktree's administrative directory name each other; otherwise it is refused with the reason.
 */
function sharedRootOf(anchor: string): SharedRoot {
  // A linked worktree and a submodule have a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(join(anchor, '.git'), { throwIfNoEntry: false })?.isFile() !== true) return { root: anchor };
  const dirs = gitDirsOf(anchor);
  if (dirs === null) return { reason: 'belongs to a git repository that cannot be read' };
  const { gitPath, commonPath } = dirs;
  if (canonical(gitPath) === canonical(commonPath)) {
    // A checkout whose git directory is its own: a submodule of a superproject (its git directory sits in the superproject's
    // .git, also under a linked worktree of it), or a checkout that stands for itself.
    const superproject = resolveSuperprojectRoot(anchor);
    if (superproject !== null) return submoduleProjectOf(anchor, superproject);
    return isBareGitDir(commonPath, anchor) ? { root: canonical(commonPath) } : { root: anchor };
  }

  // A linked worktree: its administrative directory must name this .git back.
  if (backPointerOf(gitPath) !== canonical(join(anchor, '.git'))) {
    return { reason: 'the git directory of this linked worktree does not name it back' };
  }
  if (isBareGitDir(commonPath, anchor)) return { root: canonical(commonPath) };
  const main = mainCheckoutOf(commonPath, anchor);
  return main === null ? { reason: 'core.worktree does not name the main worktree' } : { root: main };
}

/**
 * The project of a submodule checkout: the same path inside the main worktree of its superproject, so a linked worktree of
 * the superproject shares the memory of the main one. That checkout must be initialized there (it has a .git entry).
 */
function submoduleProjectOf(checkout: string, superproject: string): SharedRoot {
  const shared = sharedRootOf(superproject);
  if ('reason' in shared) return shared;
  const mapped = canonical(join(shared.root, relative(canonical(superproject), canonical(checkout))));
  if (!existsSync(join(mapped, '.git'))) {
    return { reason: 'submodule checkout is missing or not initialized in the main worktree of its superproject' };
  }
  return { root: mapped };
}

/**
 * The identity of a checkout, which names its per-checkout state: its git directory relative to the common directory, which does
 * not change when the checkout moves. `.` for the main worktree and outside git, `worktrees/<name>` for a linked worktree. A
 * submodule takes the identity of the superproject it belongs to. A repository other than the one that roots the memory (a
 * workspace holding several) is prefixed with the path of its main checkout from that root, as `a:.` or `super/sub:.`.
 * Null when the directory is in git and git cannot say, or its memory root is refused by a shared-root refusal: callers write
 * nothing then.
 */
export function checkoutIdentity(dir: string): string | null {
  const checkout = canonical(dir);
  const superproject = resolveSuperprojectRoot(checkout);
  const owner = superproject === null ? checkout : canonical(superproject);
  const dirs = gitDirsOf(owner);
  if (dirs === null) return findGitMetadataDir(checkout) === null ? '.' : null;
  const gitIdentity = relative(canonical(dirs.commonPath), canonical(dirs.gitPath)).split(sep).join('/') || '.';

  const location = resolveMemoryLocation(owner);
  if (!location.ok) return gitIdentity;
  const main = sharedRootOf(owner);
  if ('reason' in main) return null;
  const mainRoot = canonical(main.root);
  if (mainRoot === location.projectRoot) return gitIdentity;
  return `${relative(location.projectRoot, mainRoot).split(sep).join('/')}:${gitIdentity}`;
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

function finish(projectRoot: string, omcRoot: string): MemoryLocation {
  const legacy = getProjectOmcDir(homedir());
  const sharedLegacy = legacy !== omcRoot && existsSync(legacy) && statSync(legacy).isDirectory() ? legacy : null;
  return { ok: true, projectRoot, omcRoot, sharedLegacy };
}
