/**
 * Mirror sources: an entry that mirrors a file of its project keeps the file as a source, `mirror:<absolute path>`, and OMC
 * checks whether that file is there. Only a file inside the project directory is checked, and a link anywhere on the way is never
 * followed. `missing` means the file is not there; a file OMC cannot read is `unknown`, and a path it does not check is `refused`.
 * Only `missing` says the file is gone, so only it may hide an entry.
 */

import { accessSync, constants, lstatSync, type Stats } from 'node:fs';
import * as nodePath from 'node:path';
import { MOVED_NOTE_SOURCE_PREFIX } from '../../hooks/wiki/lifecycle.js';

/** Source prefix of an entry that mirrors a file: the source holds `mirror:<absolute path>`. */
export const MIRROR_SOURCE_PREFIX = 'mirror:';

/** What OMC knows about the file an entry mirrors. */
export type MirrorPresence =
  | { state: 'present' }
  | { state: 'missing' }
  /** The file may be there, but OMC cannot read it, for example without permission. */
  | { state: 'unknown'; reason: string }
  /** The path is one OMC does not check: outside the project directory, behind a link, or not a regular file. */
  | { state: 'refused'; reason: string };

/** True when the file is inside the directory by its text: no step up leaves the directory, and the directory itself is not the file. */
export function isInsideDirectory(
  file: string,
  dir: string,
  pathApi: Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'sep'> = nodePath,
): boolean {
  const rel = pathApi.relative(dir, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
}

/** The state of the file a mirror names. The file must lie inside dir, the project directory; null means there is no project directory, so nothing is checked. */
export function mirrorPresence(file: string, dir: string | null): MirrorPresence {
  if (dir === null) return refused('there is no project directory to check the file against');
  if (!nodePath.isAbsolute(file)) return refused('the path is not absolute');
  if (/\p{Cc}/u.test(file)) return refused('the path has a control character');
  const target = nodePath.resolve(file);
  const root = nodePath.resolve(dir);
  if (!isInsideDirectory(target, root)) return refused('the path is outside the project directory');

  // Every step from the project directory down to the file is looked at without following it: a link is refused, not read through.
  const steps = nodePath.relative(root, target).split(nodePath.sep);
  let current = root;
  for (const [index, step] of steps.entries()) {
    current = nodePath.join(current, step);
    let stat: Stats;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return absentOrUnknown(error);
    }
    if (stat.isSymbolicLink()) return refused('a link is on the way to the file, and links are not followed');
    if (index < steps.length - 1) {
      // A step that is not a directory cannot hold the file, so the file is not there.
      if (!stat.isDirectory()) return { state: 'missing' };
    } else if (!stat.isFile()) {
      return refused('the path is not a regular file');
    }
  }

  try {
    accessSync(target, constants.R_OK);
  } catch (error) {
    return unreadable(error);
  }
  return { state: 'present' };
}

/**
 * The source an entry gets for the file it mirrors. Refused unless the file is there now: a mirror of a file that is not there would
 * hide the entry at once.
 */
export function mirrorSource(file: string, dir: string | null): string {
  const presence = mirrorPresence(file, dir);
  if (presence.state === 'missing') throw new Error('mirrors: the file does not exist');
  if (presence.state !== 'present') throw new Error(`mirrors: ${presence.reason}`);
  return `${MIRROR_SOURCE_PREFIX}${nodePath.resolve(file)}`;
}

/** True when a source is a mirror source. */
function isMirrorSource(source: string): boolean {
  return source.startsWith(MIRROR_SOURCE_PREFIX);
}

/** True when a source is the note an entry was moved from: the page keeps it, and a write does not name it. */
function isMovedNoteSource(source: string): boolean {
  return source.startsWith(MOVED_NOTE_SOURCE_PREFIX);
}

/** The file an entry mirrors, read from its sources; undefined when the entry mirrors no file. */
export function mirrorOf(sources: readonly string[]): string | undefined {
  const source = sources.find(item => isMirrorSource(item) && item.length > MIRROR_SOURCE_PREFIX.length);
  return source === undefined ? undefined : source.slice(MIRROR_SOURCE_PREFIX.length);
}

/**
 * The sources a write gives an entry: the source the call names, then the mirror. Without a source the sources the entry keeps stay,
 * and without a new mirror the mirror it keeps stays. The note an entry was moved from is left out of the kept sources: the page keeps
 * its own, and a write that names sources must not name it. A source that names a mirror is refused: a mirror is given as mirrors.
 * Undefined when the call gives neither a source nor a mirror, so the entry keeps all its sources.
 */
export function sourcesFor(kept: readonly string[], source: string | undefined, mirror: string | undefined): string[] | undefined {
  if (source !== undefined && isMirrorSource(source)) throw new Error('sources: a file an entry mirrors is given as mirrors');
  if (source === undefined && mirror === undefined) return undefined;
  const base = source === undefined ? kept.filter(item => !isMirrorSource(item) && !isMovedNoteSource(item)) : [source];
  const current = mirror ?? kept.find(isMirrorSource);
  return current === undefined ? base : [...base, current];
}

function refused(reason: string): MirrorPresence {
  return { state: 'refused', reason };
}

function unreadable(error: unknown): MirrorPresence {
  return { state: 'unknown', reason: `cannot read the file (${codeOf(error)})` };
}

/** A path that is not there, or a step that cannot hold it, is missing; any other failure to look is unknown. */
function absentOrUnknown(error: unknown): MirrorPresence {
  const code = codeOf(error);
  return code === 'ENOENT' || code === 'ENOTDIR' ? { state: 'missing' } : unreadable(error);
}

function codeOf(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown error';
}
