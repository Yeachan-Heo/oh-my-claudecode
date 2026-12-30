/**
 * Applies a patch: plans it in memory (plan.ts), stores the original bytes of every file it changes (undo.ts), writes
 * the changes in order, and restores the touched files when a write fails. The writer is a parameter so a test can
 * make one write fail.
 */
import { type PatchTargetResolver, type PlannedChange } from './plan.js';
import { type PlannedFile } from './project-files.js';
/**
 * Writes one planned change: the new content, or null to remove the file. `mode` applies to a file that is created. `planned`
 * is the file as the plan saw it; a file that has changed since is not written (PlannedFileChangedError).
 */
export type PatchWriter = (path: string, content: string | null, mode: number | undefined, planned: PlannedFile) => void;
/** The writer the tools use: it writes project files and removes files, checking each against the plan. */
export declare const writeChange: PatchWriter;
/** Puts a file back: its original bytes, or no file when `before` is null. Used when a write failed. */
export type PatchRestorer = (path: string, before: Buffer | null, mode: number | undefined, planned: PlannedFile) => void;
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
export declare function applyPatch(input: string, options: ApplyPatchOptions): AppliedPatch;
