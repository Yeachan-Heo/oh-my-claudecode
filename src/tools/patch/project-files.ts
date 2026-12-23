/**
 * Writes and removes the project files a patch changes. An existing file is replaced with its mode and owner kept
 * (atomicReplaceUserFileSync). A new file is created atomically (atomicWriteFileSync), with `mode` when it is given
 * and with the default mode for new files (0666 less the umask) otherwise.
 *
 * A patch is planned from the files as they were then, so a write made by the patch checks the file against that plan
 * (writePlannedFile, removePlannedFile). The restore of a failed patch uses writeProjectFile and removeProjectFile, which
 * check nothing: they put back bytes the patch itself wrote.
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, statSync, unlinkSync, type BigIntStats } from 'fs';
import { dirname, isAbsolute, join, relative, sep } from 'path';
import {
  atomicReplaceUserFileSync,
  atomicWriteFileSync,
  fileIdentityOf,
  sameFileIdentity,
  type UserFileSnapshot,
} from '../../lib/atomic-write.js';

export interface PlannedDirectorySnapshot {
  readonly path: string;
  readonly realPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

/** A file the plan found absent, anchored to the existing directory that will contain it. */
export interface PlannedAbsentFile {
  readonly absent: true;
  readonly anchor: PlannedDirectorySnapshot;
  readonly parentPath: string;
}

/** A file the plan found present, anchored to the directory that held it. */
export interface PlannedExistingFile extends UserFileSnapshot {
  readonly parent?: PlannedDirectorySnapshot;
}

/** What a plan saw of a file: its identity and mtime, or its absent state anchored to a parent directory. */
export type PlannedFile = PlannedExistingFile | PlannedAbsentFile | null;

/** A file changed after the plan read it. Nothing was written or removed for it. */
export class PlannedFileChangedError extends Error {}

/** Writes `content` to the file at `path`, which is a resolved path inside the project. */
export function writeProjectFile(path: string, content: string | Uint8Array, mode?: number): void {
  if (!existsSync(path)) {
    atomicWriteFileSync(path, content);
    chmodSync(path, mode ?? (0o666 & ~process.umask()));
    return;
  }
  const snapshot = snapshotProjectFile(path);
  if (snapshot === null || isPlannedAbsentFile(snapshot)) throw new Error(`target is not a regular file: ${path}`);
  if (snapshot.parent) assertDirectorySnapshotUnchanged(path, snapshot.parent);
  atomicReplaceUserFileSync(path, content, snapshot);
}

/** Removes the file at `path`; a file that is already gone is not an error. */
export function removeProjectFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function lstatOrNull(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function isPlannedAbsentFile(planned: PlannedFile): planned is PlannedAbsentFile {
  return planned !== null && 'absent' in planned;
}

/** Anchors an absent file to its nearest existing ancestor directory, so a later parent swap is refused. */
export function snapshotAbsentProjectFile(path: string): PlannedAbsentFile {
  const parentPath = dirname(path);
  let anchorPath = parentPath;
  let stats = lstatOrNull(anchorPath);
  while (stats === null) {
    const up = dirname(anchorPath);
    if (up === anchorPath) throw new Error(`No existing parent directory for ${path}`);
    anchorPath = up;
    stats = lstatOrNull(anchorPath);
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Parent of ${path} is not a directory: ${anchorPath}`);
  }
  let realPath: string;
  try {
    realPath = realpathSync(anchorPath);
  } catch {
    throw new Error(`Parent of ${path} cannot be resolved: ${anchorPath}`);
  }
  return { absent: true, anchor: { path: anchorPath, realPath, dev: stats.dev, ino: stats.ino }, parentPath };
}

/** The validated parent directory snapshot for an existing file path. */
export function snapshotParentDirectory(path: string): PlannedDirectorySnapshot {
  const parentPath = dirname(path);
  const stats = lstatOrNull(parentPath);
  if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Parent of ${path} is not a directory: ${parentPath}`);
  }
  let realPath: string;
  try {
    realPath = realpathSync(parentPath);
  } catch {
    throw new Error(`Parent of ${path} cannot be resolved: ${parentPath}`);
  }
  return { path: parentPath, realPath, dev: stats.dev, ino: stats.ino };
}

/** The identity and mtime of the file at `path` now, or its anchored absent state when there is no file. */
export function snapshotProjectFile(path: string): PlannedFile {
  if (!existsSync(path)) return snapshotAbsentProjectFile(path);
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, parent: snapshotParentDirectory(path) };
}

/** Snapshot the current target without losing the planned directory boundary used by a rollback. */
export function snapshotRollbackFile(path: string, planned: PlannedFile): PlannedFile {
  if (planned === null) return snapshotProjectFile(path);
  if (isPlannedAbsentFile(planned)) {
    assertParentChain(path, planned, true);
    const stats = lstatOrNull(path);
    if (stats === null) return planned;
    if (stats.isSymbolicLink() || !stats.isFile()) throw new Error(`${path} is not a regular file`);
    const parent = snapshotParentDirectory(path);
    assertParentChain(path, planned, true);
    return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, parent };
  }
  if (planned.parent) assertDirectorySnapshotUnchanged(path, planned.parent);
  const stats = lstatOrNull(path);
  if (stats === null) {
    return planned.parent
      ? { absent: true, anchor: planned.parent, parentPath: dirname(path) }
      : snapshotAbsentProjectFile(path);
  }
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error(`${path} is not a regular file`);
  return { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, parent: planned.parent };
}

function parentChanged(path: string): PlannedFileChangedError {
  return new PlannedFileChangedError(`parent directory changed after the patch was planned: ${path}`);
}

export function assertDirectorySnapshotUnchanged(
  path: string,
  snapshot: PlannedDirectorySnapshot,
  changed: () => Error = () => parentChanged(path),
): void {
  const stats = lstatOrNull(snapshot.path);
  let realPath: string;
  try {
    realPath = realpathSync(snapshot.path);
  } catch {
    throw changed();
  }
  if (
    stats === null ||
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    stats.dev !== snapshot.dev ||
    stats.ino !== snapshot.ino ||
    realPath !== snapshot.realPath
  ) {
    throw changed();
  }
}

function assertAnchorUnchanged(path: string, planned: PlannedAbsentFile): void {
  assertDirectorySnapshotUnchanged(path, planned.anchor);
}

function parentComponents(planned: PlannedAbsentFile, path: string): string[] {
  const rel = relative(planned.anchor.path, planned.parentPath);
  if (rel === '') return [];
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw parentChanged(path);
  return rel.split(sep);
}

function assertParentChain(path: string, planned: PlannedAbsentFile, requireParent: boolean): void {
  assertAnchorUnchanged(path, planned);
  let cursor = planned.anchor.path;
  for (const segment of parentComponents(planned, path)) {
    cursor = join(cursor, segment);
    const stats = lstatOrNull(cursor);
    if (stats === null) {
      if (requireParent) throw parentChanged(path);
      return;
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) throw parentChanged(path);
  }
}

function ensurePlannedParent(path: string, planned: PlannedAbsentFile): void {
  assertParentChain(path, planned, false);
  let cursor = planned.anchor.path;
  for (const segment of parentComponents(planned, path)) {
    cursor = join(cursor, segment);
    if (lstatOrNull(cursor) === null) {
      try {
        mkdirSync(cursor);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const stats = lstatOrNull(cursor);
    if (stats === null || stats.isSymbolicLink() || !stats.isDirectory()) throw parentChanged(path);
  }
  assertParentChain(path, planned, true);
}

function createPlannedFile(
  path: string,
  content: string | Uint8Array,
  mode: number | undefined,
  planned: PlannedAbsentFile,
): void {
  const appeared = `file was created after the patch was planned: ${path}`;
  if (lstatOrNull(path) !== null) throw new PlannedFileChangedError(appeared);
  ensurePlannedParent(path, planned);
  atomicWriteFileSync(path, content, {
    beforeRename: () => {
      assertParentChain(path, planned, true);
      if (lstatOrNull(path) !== null) throw new PlannedFileChangedError(appeared);
    },
  });
  chmodSync(path, mode ?? (0o666 & ~process.umask()));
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
  if (planned === null || isPlannedAbsentFile(planned)) {
    createPlannedFile(path, content, mode, planned ?? snapshotAbsentProjectFile(path));
    return;
  }
  assertUnchangedSince(path, planned, 'file was changed after the patch was planned');
  if (planned.parent) assertDirectorySnapshotUnchanged(path, planned.parent);
  atomicReplaceUserFileSync(path, content, planned, mode === undefined ? undefined : { mode });
}

/** Removes the file the plan read, if it is still that file. A file changed since the plan is not removed. */
export function removePlannedFile(path: string, planned: PlannedFile): void {
  if (!existsSync(path)) return;
  assertUnchangedSince(path, planned, 'file was changed after the patch was planned');
  if (planned !== null && !isPlannedAbsentFile(planned) && planned.parent) {
    assertDirectorySnapshotUnchanged(path, planned.parent);
  }
  removeProjectFile(path);
}

/** Throws PlannedFileChangedError unless `path` is still the file `planned` describes: same identity and mtime. */
function assertUnchangedSince(path: string, planned: PlannedFile, message: string): void {
  if (planned === null || isPlannedAbsentFile(planned)) {
    throw new PlannedFileChangedError(`${message}: ${path}`);
  }
  if (planned.parent) assertDirectorySnapshotUnchanged(path, planned.parent);
  let now: BigIntStats;
  try {
    now = statSync(path, { bigint: true });
  } catch {
    throw new PlannedFileChangedError(`${message}: ${path}`);
  }
  const same =
    sameFileIdentity(fileIdentityOf(now), fileIdentityOf(planned)) && now.mtimeMs === planned.mtimeMs;
  if (!same) throw new PlannedFileChangedError(`${message}: ${path}`);
  if (planned.parent) assertDirectorySnapshotUnchanged(path, planned.parent);
}
