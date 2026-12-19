/**
 * Writes and removes the project files a patch changes. An existing file is replaced with its mode and owner kept
 * (atomicReplaceUserFileSync). A new file is created atomically (atomicWriteFileSync), with `mode` when it is given
 * and with the default mode for new files (0666 less the umask) otherwise.
 *
 * A patch is planned from the files as they were then, so a write made by the patch checks the file against that plan
 * (writePlannedFile, removePlannedFile). The restore of a failed patch uses writeProjectFile and removeProjectFile, which
 * check nothing: they put back bytes the patch itself wrote.
 */

import { chmodSync, existsSync, statSync, unlinkSync } from 'fs';
import {
  atomicReplaceUserFileSync,
  atomicWriteFileSync,
  fileIdentityOf,
  sameFileIdentity,
  type UserFileSnapshot,
} from '../../lib/atomic-write.js';

/** What a plan saw of a file: its identity and mtime, or null when there was no file. */
export type PlannedFile = UserFileSnapshot | null;

/** A file changed after the plan read it. Nothing was written or removed for it. */
export class PlannedFileChangedError extends Error {}

/** Writes `content` to the file at `path`, which is a resolved path inside the project. */
export function writeProjectFile(path: string, content: string | Uint8Array, mode?: number): void {
  if (!existsSync(path)) {
    atomicWriteFileSync(path, content);
    chmodSync(path, mode ?? (0o666 & ~process.umask()));
    return;
  }
  atomicReplaceUserFileSync(path, content, snapshotProjectFile(path) as UserFileSnapshot);
}

/** Removes the file at `path`; a file that is already gone is not an error. */
export function removeProjectFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

/** The identity and mtime of the file at `path` now, or null when there is no file. */
export function snapshotProjectFile(path: string): PlannedFile {
  if (!existsSync(path)) return null;
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs };
}

/**
 * Writes the content a plan computed from the file as the plan saw it. Throws PlannedFileChangedError, with nothing
 * written, when the file has appeared where the plan found none, has gone, or is not the file the plan read.
 */
export function writePlannedFile(
  path: string,
  content: string | Uint8Array,
  mode: number | undefined,
  planned: PlannedFile,
): void {
  if (planned === null) {
    if (existsSync(path)) throw new PlannedFileChangedError(`file was created after the patch was planned: ${path}`);
    writeProjectFile(path, content, mode);
    return;
  }
  assertUnchangedSince(path, planned, 'file was changed after the patch was planned');
  atomicReplaceUserFileSync(path, content, planned);
}

/** Removes the file the plan read, if it is still that file. A file changed since the plan is not removed. */
export function removePlannedFile(path: string, planned: PlannedFile): void {
  if (!existsSync(path)) return;
  assertUnchangedSince(path, planned, 'file was changed after the patch was planned');
  removeProjectFile(path);
}

/** Throws PlannedFileChangedError unless `path` is still the file `planned` describes: same identity and mtime. */
function assertUnchangedSince(path: string, planned: PlannedFile, message: string): void {
  const now = snapshotProjectFile(path);
  const same =
    now !== null &&
    planned !== null &&
    sameFileIdentity(fileIdentityOf(now), fileIdentityOf(planned)) &&
    now.mtimeMs === planned.mtimeMs;
  if (!same) throw new PlannedFileChangedError(`${message}: ${path}`);
}
