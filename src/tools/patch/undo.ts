/**
 * Undo records of applied patches. A record keeps the original bytes of every file a patch changes, in
 * `<undoDir>/<id>/`, with a manifest that lists the files by project-relative path. The record is complete before the
 * first file is written. /rewind follows only the edit tools of Claude Code, so these records are the way back.
 */

import { createHash } from 'crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { join, relative, resolve as resolvePath } from 'path';
import { openRegularFile, readRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { PatchError } from './parser.js';
import type { PatchTargetResolver, PlannedChange } from './plan.js';
import {
  PlannedFileChangedError,
  removePlannedFile,
  snapshotAbsentProjectFile,
  snapshotParentDirectory,
  writePlannedFile,
  type PlannedFile,
} from './project-files.js';

const MANIFEST = 'manifest.json';
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COPY_NAME = /^\d+\.bin$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** The undo records a project keeps. Saving one more removes the oldest, so the copies stay bounded by this many patches. */
export const MAX_UNDO_RECORDS = 50;

/**
 * `copy` names the original bytes in the record directory, null when the file did not exist before the patch. `mode`
 * is the permission bits to give the file back, when it had any. `after` is the sha256 of the bytes the patch wrote, null
 * when the patch removed the file: undo refuses a file whose current state is neither that nor the original.
 */
export interface UndoManifest {
  version: 1;
  root: string;
  files: Array<{ path: string; copy: string | null; mode?: number; after: string | null }>;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readRecordFile(path: string, id: string): Buffer {
  let fd: number;
  try {
    fd = openRegularFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOTREG') throw new PatchError(`Patch record ${id} is damaged`);
    throw error;
  }
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readUndoTarget(
  path: string,
  entryPath: string,
  id: string,
): { snapshot: PlannedFile; bytes: Buffer | null } {
  let fd: number;
  try {
    fd = openRegularFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { snapshot: snapshotAbsentProjectFile(path), bytes: null };
    if (code === 'ENOTREG') throw new PatchError(`Refusing to undo patch ${id}: ${entryPath} is not a regular file`);
    throw error;
  }
  try {
    const stats = fstatSync(fd, { bigint: true });
    return {
      snapshot: { dev: stats.dev, ino: stats.ino, mtimeMs: stats.mtimeMs, parent: snapshotParentDirectory(path) },
      bytes: readFileSync(fd),
    };
  } finally {
    closeSync(fd);
  }
}

/** Writes the record of `changes` under `<undoDir>/<id>/`. A failure leaves no record behind. */
export function saveUndoRecord(undoDir: string, id: string, root: string, changes: PlannedChange[]): void {
  const dir = join(undoDir, id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const files = changes.map((change, index) => {
      let copy: string | null = null;
      if (change.before !== null) {
        copy = `${index}.bin`;
        writeFileSync(join(dir, copy), change.before, { mode: 0o600, flag: 'wx' });
      }
      const after = change.after === null ? null : sha256(Buffer.from(change.after, 'utf8'));
      return { path: relative(root, change.path), copy, mode: change.beforeMode ?? change.mode, after };
    });
    const manifest: UndoManifest = { version: 1, root, files };
    writeFileSync(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  pruneUndoRecords(undoDir, id);
}

/** Modification time of a record's manifest, 0 when it has none (such a record is the first to go). */
function savedAt(undoDir: string, id: string): number {
  try {
    return statSync(join(undoDir, id, MANIFEST)).mtimeMs;
  } catch {
    return 0;
  }
}

/** Removes the oldest records beyond MAX_UNDO_RECORDS. The record `keep` (the one just saved) is never removed. */
function pruneUndoRecords(undoDir: string, keep: string): void {
  const ids = readdirSync(undoDir).filter((name) => RECORD_ID.test(name));
  if (ids.length <= MAX_UNDO_RECORDS) return;
  const newestFirst = ids
    .map((id) => ({ id, time: id === keep ? Number.POSITIVE_INFINITY : savedAt(undoDir, id) }))
    .sort((a, b) => b.time - a.time || (a.id < b.id ? -1 : 1));
  for (const { id } of newestFirst.slice(MAX_UNDO_RECORDS)) removeUndoRecord(undoDir, id);
}

/** Deletes the record of `id`. */
export function removeUndoRecord(undoDir: string, id: string): void {
  rmSync(join(undoDir, id), { recursive: true, force: true });
}

/**
 * Puts back the files of the record `id`: a file the patch changed gets its original bytes, a file the patch added is
 * removed. A file that was edited after the patch is not touched: when any file is in that state, nothing is written and
 * PatchError names the files. The record is deleted once every file is back. Throws PatchError when there is no record.
 */
export function undoPatch(undoDir: string, id: string, resolve: PatchTargetResolver): string[] {
  const dir = join(undoDir, id);
  const manifestPath = join(dir, MANIFEST);
  if (!RECORD_ID.test(id) || !existsSync(manifestPath)) throw new PatchError(`No patch record with id ${id}`);
  let manifestText: string;
  try {
    manifestText = readRegularFile(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOTREG') throw new PatchError(`Patch record ${id} is damaged`);
    throw error;
  }
  const manifest = readManifest(manifestText, id);
  const targets = manifest.files.map((entry) => resolve(entry.path, false));
  const linked = manifest.files.filter((_, index) => targets[index].symlink);
  if (linked.length > 0) {
    throw new PatchError(
      `Refusing to undo patch ${id}: ${linked.map((entry) => entry.path).join(', ')} is a symbolic link; ` +
        'a patch does not undo through a link to another file',
    );
  }
  const redirected = manifest.files.filter((entry, index) => targets[index].path !== resolvePath(manifest.root, entry.path));
  if (redirected.length > 0) {
    throw new PatchError(
      `Refusing to undo patch ${id}: ${redirected.map((entry) => entry.path).join(', ')} no longer resolves to its recorded location; ` +
        'a parent directory may have been replaced by a link',
    );
  }
  const preflight = targets.map((target, index) => readUndoTarget(target.path, manifest.files[index].path, id));
  const snapshots: PlannedFile[] = preflight.map((item) => item.snapshot);
  const accepted = manifest.files.map((entry, index) => {
    const bytes = preflight[index].bytes;
    const current = bytes === null ? null : sha256(bytes);
    const original = entry.copy === null ? null : sha256(readRecordFile(join(dir, entry.copy), id));
    return current === entry.after || current === original ? { current } : null;
  });
  const changedSince = manifest.files.filter((_, index) => accepted[index] === null);
  if (changedSince.length > 0) {
    throw new PatchError(
      `Refusing to undo patch ${id}: ${changedSince.map((entry) => entry.path).join(', ')} changed after the patch; ` +
        'undo it by hand, or edit the file back to the patched state and undo again',
    );
  }
  const restored: string[] = [];
  for (let index = manifest.files.length - 1; index >= 0; index--) {
    const entry = manifest.files[index];
    const target = resolve(entry.path, false);
    if (target.symlink) {
      throw new PatchError(`Refusing to undo patch ${id}: ${entry.path} is a symbolic link`);
    }
    if (target.path !== resolvePath(manifest.root, entry.path)) {
      throw new PatchError(
        `Refusing to undo patch ${id}: ${entry.path} no longer resolves to its recorded location; ` +
          'a parent directory may have been replaced by a link',
      );
    }
    const currentBytes = readUndoTarget(target.path, entry.path, id).bytes;
    const current = currentBytes === null ? null : sha256(currentBytes);
    if (current !== accepted[index]?.current) {
      throw new PatchError(
        `Refusing to undo patch ${id}: ${entry.path} changed while the undo was running; run undo again`,
      );
    }
    try {
      if (entry.copy === null) removePlannedFile(target.path, snapshots[index]);
      else writePlannedFile(target.path, readRecordFile(join(dir, entry.copy), id), entry.mode, snapshots[index]);
    } catch (error) {
      if (error instanceof PlannedFileChangedError) {
        throw new PatchError(`Refusing to undo patch ${id}: ${error.message}`);
      }
      throw error;
    }
    restored.push(entry.path);
  }
  removeUndoRecord(undoDir, id);
  return restored;
}

function readManifest(text: string, id: string): UndoManifest {
  const damaged = (): PatchError => new PatchError(`Patch record ${id} is damaged`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw damaged();
  }
  const manifest = parsed as Partial<UndoManifest> | null;
  if (manifest?.version !== 1 || typeof manifest.root !== 'string' || manifest.root === '' || !Array.isArray(manifest.files)) throw damaged();
  for (const entry of manifest.files) {
    const copyOk = entry.copy === null || (typeof entry.copy === 'string' && COPY_NAME.test(entry.copy));
    const modeOk = entry.mode === undefined || (Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o7777);
    const afterOk = entry.after === null || (typeof entry.after === 'string' && SHA256.test(entry.after));
    if (typeof entry.path !== 'string' || !copyOk || !modeOk || !afterOk) throw damaged();
  }
  return manifest as UndoManifest;
}
