/**
 * The files a patch may name. A path is relative to the project root (an absolute path is read the same way). The file
 * must stay inside the real project root, also through symlinks, and must not be inside `.git`. These checks run
 * whatever OMC_RESTRICT_TOOL_PATHS says: the Edit(...) permission rules cover built-in tools only, so this is the
 * boundary for patches.
 */

import { lstatSync, realpathSync, statSync, type Stats } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { resolveToolFile } from '../tool-output.js';
import { PatchError } from './parser.js';
import type { PatchTarget } from './plan.js';

/**
 * Resolves a path of a patch to the file it names. `mustExist` is set for Delete File and Update File. For a file that
 * does not exist yet, the nearest existing directory above it is resolved through its symlinks, and the file is the path
 * below that real directory, so the checks and the write see the same place.
 * @throws PatchError when the path is outside the project, inside `.git`, or (with mustExist) missing.
 */
export function resolvePatchTarget(file: string, mustExist: boolean): PatchTarget {
  const root = realpathSync(validateWorkingDirectory());
  const given = resolve(root, file);
  // An absolute path may name the project through a link (a temp directory that is a link on macOS): its parent is
  // resolved first, the file name is kept, so the check compares like with like.
  const lexical = isAbsolute(file) ? join(realParentOf(given, file), basename(given)) : given;
  checkInside(file, root, lexical);
  const lexicalStats = lstatOrNull(lexical);
  if (lexicalStats !== null) {
    const real = resolveExisting(lexical, file);
    checkInside(file, root, real);
    return lexicalStats.isSymbolicLink() ? { path: real, exists: true, symlink: true } : { path: real, exists: true };
  }
  if (mustExist) throw new PatchError(`No such file: ${file}`);
  let ancestor = dirname(lexical);
  while (lstatOrNull(ancestor) === null) ancestor = dirname(ancestor);
  const realAncestor = resolveExisting(ancestor, file);
  // The nearest existing path must be a directory: below a regular file no new file can be created.
  if (!statSync(realAncestor).isDirectory()) throw new PatchError(`Path is below a file, not a directory: ${file}`);
  const real = join(realAncestor, relative(ancestor, lexical));
  checkInside(file, root, real);
  return { path: real, exists: false };
}

/** The real path of the directory that holds `path`: the nearest existing directory above it, through its links. */
function realParentOf(path: string, file: string): string {
  let ancestor = dirname(path);
  while (lstatOrNull(ancestor) === null) ancestor = dirname(ancestor);
  return join(resolveExisting(ancestor, file), relative(ancestor, dirname(path)));
}

/** The real path of an existing path inside the project. A dangling link or a link loop names the patch path it came from. */
function resolveExisting(path: string, file: string): string {
  try {
    return resolveToolFile(path, { insideProject: true });
  } catch (error) {
    throw new PatchError(`Cannot resolve ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Refuses an absolute path outside the root, the root itself, and any path inside a `.git` directory. */
function checkInside(file: string, root: string, abs: string): void {
  const rel = relative(root, abs);
  if (rel === '') throw new PatchError(`Path is the project root: ${file}`);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new PatchError(`Path is outside the project root: ${file}`);
  }
  if (rel.split(sep).some(namesGitDirectory)) {
    throw new PatchError(`Path is inside .git, which the patch and text tools do not edit: ${file}`);
  }
}

/**
 * True for a path part that Windows resolves to `.git`: `.git` in any letter case, with trailing dots or spaces (which
 * Windows drops), with a stream after a colon (`.git::$INDEX_ALLOCATION`), or the 8.3 short name (`GIT~1`). The check is
 * by name on every platform, so a directory of that name is refused on Linux too.
 */
function namesGitDirectory(part: string): boolean {
  const name = part.toLowerCase().split(':')[0].replace(/[. ]+$/, '');
  return name === '.git' || /^git~\d+$/.test(name);
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}
