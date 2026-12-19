/**
 * Undo records of applied patches. A record keeps the original bytes of every file a patch changes, in
 * `<undoDir>/<id>/`, with a manifest that lists the files by project-relative path. The record is complete before the
 * first file is written. /rewind follows only the edit tools of Claude Code, so these records are the way back.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import { PatchError } from './parser.js';
import type { PatchTargetResolver, PlannedChange } from './plan.js';
import { removeProjectFile, writeProjectFile } from './project-files.js';

const MANIFEST = 'manifest.json';
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COPY_NAME = /^\d+\.bin$/;

/**
 * `copy` names the original bytes in the record directory, null when the file did not exist before the patch. `mode`
 * is the permission bits to give the file back, when it had any.
 */
export interface UndoManifest {
  version: 1;
  files: Array<{ path: string; copy: string | null; mode?: number }>;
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
      return { path: relative(root, change.path), copy, mode: change.mode };
    });
    const manifest: UndoManifest = { version: 1, files };
    writeFileSync(join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Deletes the record of `id`. */
export function removeUndoRecord(undoDir: string, id: string): void {
  rmSync(join(undoDir, id), { recursive: true, force: true });
}

/**
 * Puts back the files of the record `id`: a file the patch changed gets its original bytes, a file the patch added is
 * removed. The record is deleted once every file is back. Throws PatchError when there is no such record.
 */
export function undoPatch(undoDir: string, id: string, resolve: PatchTargetResolver): string[] {
  const dir = join(undoDir, id);
  const manifestPath = join(dir, MANIFEST);
  if (!RECORD_ID.test(id) || !existsSync(manifestPath)) throw new PatchError(`No patch record with id ${id}`);
  const manifest = readManifest(readFileSync(manifestPath, 'utf8'), id);
  const restored: string[] = [];
  for (const entry of [...manifest.files].reverse()) {
    const target = resolve(entry.path, false);
    if (entry.copy === null) removeProjectFile(target.path);
    else writeProjectFile(target.path, readFileSync(join(dir, entry.copy)), entry.mode);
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
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) throw damaged();
  for (const entry of manifest.files) {
    const copyOk = entry.copy === null || (typeof entry.copy === 'string' && COPY_NAME.test(entry.copy));
    const modeOk = entry.mode === undefined || (Number.isInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o7777);
    if (typeof entry.path !== 'string' || !copyOk || !modeOk) throw damaged();
  }
  return manifest as UndoManifest;
}
