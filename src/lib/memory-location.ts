/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * Inside a git repository or a workspace the memory belongs to that root. A linked worktree belongs to the main
 * worktree of its repository (the bare repository's directory when it has no main worktree), so its memory is not lost
 * with `git worktree remove`. Outside them it belongs to the directory itself. The shared ~/.omc is never a project's
 * memory: it is reported as sharedLegacy so callers can show it. A home directory or a filesystem root is never a
 * project, so a memory location there is refused.
 */

import { execFileSync } from 'child_process';
import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import { findWorkspaceRoot, getGitTopLevel, getOmcRoot, getProjectOmcDir, isSensitiveStateLocation } from './worktree-paths.js';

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
  return finish(project, getOmcRoot(project, env));
}

/**
 * The root that holds the memory of a git anchor. A linked worktree (its git dir differs from the common dir) belongs to
 * its repository: the directory above the common .git, or the common directory of a bare repository, so its memory
 * outlives `git worktree remove`. A main worktree and a submodule stand for themselves. Null when git cannot say.
 */
function sharedRootOf(anchor: string): string | null {
  // A linked worktree has a .git file; a main worktree has a .git directory and needs no git call.
  if (statSync(join(anchor, '.git'), { throwIfNoEntry: false })?.isFile() !== true) return anchor;
  let output: string;
  try {
    output = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], {
      cwd: anchor,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    return null;
  }
  const [gitDir, commonDir] = output.trim().split(/\r?\n/);
  if (gitDir === undefined || commonDir === undefined) return null;
  if (canonical(gitDir) === canonical(commonDir)) return anchor;
  return canonical(basename(commonDir) === '.git' ? dirname(commonDir) : commonDir);
}

function finish(projectRoot: string, omcRoot: string): MemoryLocation {
  const legacy = getProjectOmcDir(homedir());
  const sharedLegacy = legacy !== omcRoot && existsSync(legacy) && statSync(legacy).isDirectory() ? legacy : null;
  return { ok: true, projectRoot, omcRoot, sharedLegacy };
}
