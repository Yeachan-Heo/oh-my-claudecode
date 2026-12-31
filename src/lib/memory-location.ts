/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * Inside a git repository or a workspace the memory belongs to that root. A linked worktree belongs to the main
 * worktree of its repository, so its memory is not lost with `git worktree remove`. A bare repository, or a container
 * whose `.git` names one, is its own project: that is where its linked worktrees resolve to. A submodule belongs to the
 * same path inside the main worktree of its superproject. A repository whose git directory lies outside its work tree
 * (--separate-git-dir) belongs to its main worktree. Outside them it belongs to the directory itself. The shared ~/.omc is
 * never a project's memory: it is reported as sharedLegacy so callers can show it. A home directory or a filesystem root is
 * never a project, so a memory location there is refused.
 */

import { execFileSync } from 'child_process';
import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, relative, resolve, sep } from 'path';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import {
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

// The limit on every git call that decides a memory location. The hooks and the tools use the same limit, so they agree.
const GIT_TIMEOUT_MS = 5000;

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
 * The bare repository a directory is: the directory itself when it holds one, or the bare repository its `.git` file names
 * (a container, for example `project/.git` with `gitdir: ./.bare`). Null when it is neither, or git cannot say. A bare
 * repository has no working tree, so getGitTopLevel does not find it; the cheap test is its HEAD and objects, and one git
 * question settles it.
 */
function bareRepositoryOf(directory: string): string | null {
  const dotGit = statSync(join(directory, '.git'), { throwIfNoEntry: false });
  if (dotGit?.isDirectory()) return null;
  if (dotGit === undefined && !(existsSync(join(directory, 'HEAD')) && existsSync(join(directory, 'objects')))) return null;
  const [isBare, gitDir] = gitOutput(directory, ['rev-parse', '--is-bare-repository', '--git-dir'])?.split(/\r?\n/, 2) ?? [];
  if (isBare !== 'true' || !gitDir) return null;
  return canonical(resolve(directory, gitDir));
}

/** The main worktree of a repository: the first entry of `git worktree list`. Null when git cannot say or it is gone. */
function mainWorktreeOf(anchor: string): string | null {
  const entry = gitOutput(anchor, ['worktree', 'list', '--porcelain'])?.split(/\r?\n/).find((line) => line.startsWith('worktree '));
  if (entry === undefined) return null;
  const main = entry.slice('worktree '.length);
  return existsSync(main) ? canonical(main) : null;
}

/**
 * The memory location of a directory. The project is the workspace root or the git top level when that is a real
 * project; a git top level that is the home directory (for example a dotfiles repository) does not make every folder
 * under it one project, so the directory itself is used then.
 */
export function resolveMemoryLocation(dir: string, env: NodeJS.ProcessEnv = process.env): MemoryLocation {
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
    if (shared === null) return { ok: false, reason: `${dir} belongs to a git repository that cannot be read` };
    if (shared !== anchor && !existsSync(shared)) {
      return { ok: false, reason: `${dir} is a submodule whose checkout is missing from the main worktree of its superproject` };
    }
    if (!isHomeOrFilesystemRoot(shared)) project = shared;
  }

  if (project === null) {
    // A bare repository has no git top level, so it is its own project; without a repository above it, it is not a folder.
    const bare = anchor === null ? bareRepositoryOf(directory) : null;
    if (bare !== null) return finish(bare, omcRootOf(bare, env));
    if (isHomeOrFilesystemRoot(directory)) {
      return { ok: false, reason: `${dir} is a home directory or a filesystem root, not a project` };
    }
    return finish(directory, getProjectOmcDir(directory));
  }
  return finish(project, omcRootOf(project, env));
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
 * The root that holds the memory of a git anchor. A linked worktree (its git dir differs from the common dir) belongs to
 * its repository: the directory above the common .git, or the common directory of a bare repository, so its memory
 * outlives `git worktree remove`. A submodule belongs to its place in the main worktree of its superproject. A repository
 * whose git directory lies outside its work tree belongs to its main worktree. A main worktree stands for itself. Null when
 * git cannot say.
 */
function sharedRootOf(anchor: string): string | null {
  // A linked worktree and a submodule have a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(join(anchor, '.git'), { throwIfNoEntry: false })?.isFile() !== true) return anchor;
  const dirs = gitDirsOf(anchor);
  if (dirs === null) return null;
  const { gitPath, commonPath } = dirs;
  if (commonPath.includes(`${sep}.git${sep}modules${sep}`)) return submoduleProjectOf(anchor, commonPath);
  if (canonical(gitPath) === canonical(commonPath)) {
    // The git directory is the common one: a main worktree (possibly with --separate-git-dir), or a container of a bare repository.
    return isBareGitDir(commonPath, anchor) ? canonical(commonPath) : anchor;
  }
  if (basename(commonPath) === '.git') return canonical(dirname(commonPath));
  return isBareGitDir(commonPath, anchor) ? canonical(commonPath) : mainWorktreeOf(anchor);
}

/**
 * The project of a submodule checkout: the same path inside the main worktree of its superproject, so a linked worktree of
 * the superproject shares the memory of the main one. With no superproject answer, the checkout that the git directory names
 * (core.worktree, relative to it) is used.
 */
function submoduleProjectOf(checkout: string, gitDir: string): string | null {
  const superproject = resolveSuperprojectRoot(checkout);
  if (superproject === null) return submoduleCheckoutOf(checkout, gitDir);
  const shared = sharedRootOf(superproject);
  if (shared === null) return null;
  return canonical(join(shared, relative(canonical(superproject), canonical(checkout))));
}

/**
 * The checkout of a submodule, from the git directory it shares with its linked worktrees (`.git/modules/<name>`). Its
 * core.worktree names the checkout, relative to that directory. Null when git cannot say.
 */
function submoduleCheckoutOf(anchor: string, gitDir: string): string | null {
  const worktree = gitOutput(anchor, ['--git-dir', gitDir, 'config', '--get', 'core.worktree'])?.trim();
  return worktree ? canonical(resolve(gitDir, worktree)) : null;
}

/**
 * The identity of a checkout: its git directory relative to the common directory, which does not change when the checkout
 * moves. `.` for the main worktree, `worktrees/<name>` for a linked worktree, and `.` outside git.
 */
export function checkoutIdentity(dir: string): string {
  const dirs = gitDirsOf(resolve(dir));
  if (dirs === null) return '.';
  const identity = relative(canonical(dirs.commonPath), canonical(dirs.gitPath));
  return identity === '' ? '.' : identity.split(sep).join('/');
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
