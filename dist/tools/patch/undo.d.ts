/**
 * Undo records of applied patches. A record keeps the original bytes of every file a patch changes, in
 * `<undoDir>/<id>/`, with a manifest that lists the files by project-relative path. The record is complete before the
 * first file is written. /rewind follows only the edit tools of Claude Code, so these records are the way back.
 */
import type { PatchTargetResolver, PlannedChange } from './plan.js';
/** The undo records a project keeps. Saving one more removes the oldest, so the copies stay bounded by this many patches. */
export declare const MAX_UNDO_RECORDS = 50;
/**
 * `copy` names the original bytes in the record directory, null when the file did not exist before the patch. `mode`
 * is the permission bits to give the file back, when it had any. `after` is the sha256 of the bytes the patch wrote, null
 * when the patch removed the file: undo refuses a file whose current state is neither that nor the original.
 */
export interface UndoManifest {
    version: 1;
    root: string;
    files: Array<{
        path: string;
        copy: string | null;
        mode?: number;
        after: string | null;
    }>;
}
/** Writes the record of `changes` under `<undoDir>/<id>/`. A failure leaves no record behind. */
export declare function saveUndoRecord(undoDir: string, id: string, root: string, changes: PlannedChange[]): void;
/** Deletes the record of `id`. */
export declare function removeUndoRecord(undoDir: string, id: string): void;
/**
 * Puts back the files of the record `id`: a file the patch changed gets its original bytes, a file the patch added is
 * removed. A file that was edited after the patch is not touched: when any file is in that state, nothing is written and
 * PatchError names the files. The record is deleted once every file is back. Throws PatchError when there is no record.
 */
export declare function undoPatch(undoDir: string, id: string, resolve: PatchTargetResolver): string[];
