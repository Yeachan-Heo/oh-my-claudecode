/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * Inside a git repository or a workspace the memory belongs to that root. A linked worktree belongs to the main
 * worktree of its repository (the bare repository's directory when it has no main worktree; the submodule checkout for a
 * submodule), so its memory is not lost with `git worktree remove`. Outside them it belongs to the directory itself. The
 * shared ~/.omc is never a project's memory: it is reported as sharedLegacy so callers can show it. A home directory or a filesystem root is never a
 * project, so a memory location there is refused.
 */

import { execFileSync } from 'child_process';
import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve, sep } from 'path';
import {
  findWorkspaceRoot,
  getGitTopLevel,
  getOmcRoot,
  getProjectIdentifier,
  getProjectOmcDir,
  isSensitiveStateLocation,
} from './worktree-paths.js';

export type MemoryLocation =
  | { ok: true; projectRoot: string; omcRoot: string; sharedLegacy: string | null }
  | { ok: false; reason: string };

/** Realpath of a path that exists, or the resolved path otherwise. */
function canonical(path: string): string {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

function isHomeOrFilesystemRoot(path: string): boolean {
  const canonicalPath = canonical(path);
  return canonicalPath === canonical(homedir()) || dirname(canonicalPath) === canonicalPath;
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
    if (!isHomeOrFilesystemRoot(shared)) project = shared;
  }

  if (project === null) {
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
 * OMC_STATE_DIR.
 */
function omcRootOf(project: string, env: NodeJS.ProcessEnv): string {
  if (getGitTopLevel(project) !== null || findWorkspaceRoot(project, env) !== null) return getOmcRoot(project, env);
  return env.OMC_STATE_DIR ? join(env.OMC_STATE_DIR, getProjectIdentifier(project, env)) : getProjectOmcDir(project);
}

/**
 * The root that holds the memory of a git anchor. A linked worktree (its git dir differs from the common dir) belongs to
 * its repository: the directory above the common .git, or the common directory of a bare repository, so its memory
 * outlives `git worktree remove`. A linked worktree of a submodule belongs to the submodule checkout, which then shares
 * the .omc of its superproject. A main worktree stands for itself. Null when git cannot say.
 */
function sharedRootOf(anchor: string): string | null {
  // A linked worktree has a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(join(anchor, '.git'), { throwIfNoEntry: false })?.isFile() !== true) return anchor;
  let output: string;
  try {
    // No --path-format: git before 2.31 does not know it. Both paths are resolved against the call directory below.
    output = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: anchor,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    });
  } catch {
    return null;
  }
  const [gitDir, commonDir] = output.split(/\r?\n/, 2);
  if (gitDir === undefined || commonDir === undefined) return null;
  const gitPath = resolve(anchor, gitDir);
  const commonPath = resolve(anchor, commonDir);
  if (canonical(gitPath) === canonical(commonPath)) return anchor;
  if (commonPath.includes(`${sep}.git${sep}modules${sep}`)) return submoduleCheckoutOf(anchor, commonPath);
  return canonical(basename(commonPath) === '.git' ? dirname(commonPath) : commonPath);
}

/**
 * The checkout of a submodule, from the git directory it shares with its linked worktrees (`.git/modules/<name>`). Its
 * core.worktree names the checkout, relative to that directory. Null when git cannot say.
 */
function submoduleCheckoutOf(anchor: string, gitDir: string): string | null {
  let worktree: string;
  try {
    worktree = execFileSync('git', ['--git-dir', gitDir, 'config', '--get', 'core.worktree'], {
      cwd: anchor,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 2000,
    }).trim();
  } catch {
    return null;
  }
  return worktree === '' ? null : canonical(resolve(gitDir, worktree));
}

function finish(projectRoot: string, omcRoot: string): MemoryLocation {
  const legacy = getProjectOmcDir(homedir());
  const sharedLegacy = legacy !== omcRoot && existsSync(legacy) && statSync(legacy).isDirectory() ? legacy : null;
  return { ok: true, projectRoot, omcRoot, sharedLegacy };
}
