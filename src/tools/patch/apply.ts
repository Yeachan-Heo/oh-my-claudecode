/**
 * Applies a patch: plans it in memory (plan.ts), stores the original bytes of every file it changes (undo.ts), writes
 * the changes in order, and restores the touched files when a write fails. The writer is a parameter so a test can
 * make one write fail.
 */

import { createHash, randomUUID } from 'crypto';
import { closeSync, readFileSync } from 'fs';
import { relative } from 'path';
import { openRegularFile } from '../../../scripts/lib/regular-file.mjs';
import { PatchError, parsePatch } from './parser.js';
import { planPatch, type PatchTargetResolver, type PlannedChange } from './plan.js';
import {
  PlannedFileChangedError,
  removePlannedFile,
  snapshotRollbackFile,
  writePlannedFile,
  type PlannedFile,
} from './project-files.js';
import { removeUndoRecord, saveUndoRecord } from './undo.js';

/**
 * Writes one planned change: the new content, or null to remove the file. `mode` applies to a file that is created. `planned`
 * is the file as the plan saw it; a file that has changed since is not written (PlannedFileChangedError).
 */
export type PatchWriter = (path: string, content: string | null, mode: number | undefined, planned: PlannedFile) => void;

/** The writer the tools use: it writes project files and removes files, checking each against the plan. */
export const writeChange: PatchWriter = (path, content, mode, planned) => {
  if (content === null) removePlannedFile(path, planned);
  else writePlannedFile(path, content, mode, planned);
};

/** Puts a file back: its original bytes, or no file when `before` is null. Used when a write failed. */
export type PatchRestorer = (path: string, before: Buffer | null, mode: number | undefined, planned: PlannedFile) => void;

const restoreFile: PatchRestorer = (path, before, mode, planned) => {
  if (before === null) removePlannedFile(path, planned);
  else writePlannedFile(path, before, mode, planned);
};

export interface ApplyPatchOptions {
  /** Project root. Paths of the patch are relative to it, and undo records store paths relative to it. */
  root: string;
  /** Directory of the undo records, one subdirectory per patch id. */
  undoDir: string;
  resolve: PatchTargetResolver;
  /** Test seam. Defaults to writeChange. */
  write?: PatchWriter;
  /** Test seam. Defaults to restoring the original bytes of the file. */
  restore?: PatchRestorer;
}

export interface AppliedPatch {
  /** Id for apply_patch_undo; null when the patch changes no file. */
  id: string | null;
  /** File operations in the patch. */
  operations: number;
  changes: PlannedChange[];
}

/**
 * Applies `input`. Throws PatchError with nothing written when the patch cannot be planned. When a write fails, the
 * files already written are restored, the undo record is removed if every restore succeeded, and the error names the
 * file whose write failed.
 */
export function applyPatch(input: string, options: ApplyPatchOptions): AppliedPatch {
  const ops = parsePatch(input);
  const changes = planPatch(ops, options.resolve);
  if (changes.length === 0) return { id: null, operations: ops.length, changes };

  const id = randomUUID();
  saveUndoRecord(options.undoDir, id, options.root, changes);
  const write = options.write ?? writeChange;
  let attempted = 0;
  try {
    for (const change of changes) {
      attempted++;
      write(change.path, change.after, change.mode, change.planned);
    }
  } catch (error) {
    const failed = relative(options.root, changes[attempted - 1].path);
    const reason = error instanceof Error ? error.message : String(error);
    // A file that changed since the plan was not written, so only the changes before it are put back: restoring that file
    // would overwrite the edit that made it refuse.
    const written = error instanceof PlannedFileChangedError ? attempted - 1 : attempted;
    const stuck = restoreChanges(changes.slice(0, written), options.root, options.restore ?? restoreFile);
    if (stuck.length === 0) {
      removeUndoRecord(options.undoDir, id);
      throw new PatchError(`apply_patch failed at ${failed}: ${reason}. No file was changed.`);
    }
    throw new PatchError(
      `apply_patch failed at ${failed}: ${reason}. Restoring ${stuck.join(', ')} failed; undo with id ${id}.`,
    );
  }
  return { id, operations: ops.length, changes };
}

function currentRollbackHash(path: string): string | null {
  let fd: number;
  try {
    fd = openRegularFile(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return null;
    if (code === 'ENOTREG') throw new Error(`${path} is not a regular file`);
    throw error;
  }
  try {
    return createHash('sha256').update(readFileSync(fd)).digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** Puts the original bytes back, last change first. Returns the paths that could not be restored. */
function restoreChanges(changes: PlannedChange[], root: string, restore: PatchRestorer): string[] {
  const stuck: string[] = [];
  const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
  for (const change of [...changes].reverse()) {
    try {
      const after = change.after === null ? null : sha256(Buffer.from(change.after, 'utf8'));
      const before = change.before === null ? null : sha256(change.before);
      const current = currentRollbackHash(change.path);
      // The failed write may not have changed this file, or an earlier restore may already have put it back.
      if (current === before) continue;
      // An intervening edit is not overwritten: the record is kept so the user can inspect or undo it.
      if (current !== after) {
        stuck.push(relative(root, change.path));
        continue;
      }
      const planned = snapshotRollbackFile(change.path, change.planned);
      restore(change.path, change.before, change.beforeMode ?? change.mode, planned);
    } catch {
      stuck.push(relative(root, change.path));
    }
  }
  return stuck;
}
