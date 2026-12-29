/**
 * Plans a parsed patch in memory. Every file the patch touches is read and changed here, in order, so a patch that
 * fails on any hunk or operation has written nothing. The plan is the list of files whose bytes change.
 */
import { type PatchOperation } from './parser.js';
import { type PlannedFile } from './project-files.js';
/**
 * A path of the patch resolved to the file it names: `path` is where the file is read and written. `symlink` is set when
 * the path itself is a symbolic link: `path` then is the file the link points to, which a delete or a move must not touch.
 */
export interface PatchTarget {
    path: string;
    exists: boolean;
    symlink?: boolean;
}
/** Resolves a path of the patch. `mustExist` is set for Delete File and Update File. */
export type PatchTargetResolver = (file: string, mustExist: boolean) => PatchTarget;
/**
 * One file change: `before` is its bytes now (null: absent), `after` its text once the patch has run (null: removed).
 * `mode` is the permission bits of the file the bytes came from: the file's own mode, or for a moved file the mode of
 * its source. It is undefined when there is no such file.
 */
export interface PlannedChange {
    path: string;
    before: Buffer | null;
    after: string | null;
    mode: number | undefined;
    /** Mode of the original bytes when a move replaces a deleted file; undo and rollback restore it. */
    beforeMode?: number;
    /** The file as the plan saw it (null: absent). A write made from this plan checks the file against it. */
    planned: PlannedFile;
}
/** Plans the operations in order. Throws PatchError when an operation cannot apply. */
export declare function planPatch(ops: PatchOperation[], resolve: PatchTargetResolver): PlannedChange[];
