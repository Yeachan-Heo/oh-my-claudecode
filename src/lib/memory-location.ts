/**
 * Where the project memory of a directory lives: the project root and the .omc directory that holds its wiki.
 *
 * Inside a git repository or a workspace the memory belongs to that root. Outside them it belongs to the directory
 * itself. The shared ~/.omc is never a project's memory: it is reported as sharedLegacy so callers can show it.
 * A home directory or a filesystem root is never a project, so a memory location there is refused.
 */

import { existsSync, realpathSync, statSync } from 'fs';
import { homedir } from 'os';
import { dirname, resolve } from 'path';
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
  const project = anchor !== null && !isHomeOrFilesystemRoot(anchor) ? anchor : null;

  if (project === null) {
    if (isHomeOrFilesystemRoot(directory)) {
      return { ok: false, reason: `${dir} is a home directory or a filesystem root, not a project` };
    }
    return finish(directory, getProjectOmcDir(directory));
  }
  return finish(project, getOmcRoot(project, env));
}

function finish(projectRoot: string, omcRoot: string): MemoryLocation {
  const legacy = getProjectOmcDir(homedir());
  const sharedLegacy = legacy !== omcRoot && existsSync(legacy) && statSync(legacy).isDirectory() ? legacy : null;
  return { ok: true, projectRoot, omcRoot, sharedLegacy };
}
