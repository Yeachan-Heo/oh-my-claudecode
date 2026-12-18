/**
 * Undo records of applied patches. A record keeps the original bytes of every file a patch changes, in
 * `<undoDir>/<id>/`, with a manifest that lists the files by project-relative path. The record is complete before the
 * first file is written. /rewind follows only the edit tools of Claude Code, so these records are the way back.
 */

import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
import type { PlannedChange } from './plan.js';

const MANIFEST = 'manifest.json';

/** `copy` names the original bytes in the record directory; null when the file did not exist before the patch. */
export interface UndoManifest {
  version: 1;
  files: Array<{ path: string; copy: string | null }>;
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
      return { path: relative(root, change.path), copy };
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
