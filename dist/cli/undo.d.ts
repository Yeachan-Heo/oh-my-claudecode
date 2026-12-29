/**
 * Undo command - removes the last automatic turn commit (OMC_AUTO_COMMIT=1).
 *
 * Only a HEAD that carries an OMC-Session trailer, is not in any remote branch, and whose tracked files have no uncommitted
 * changes can be undone. The undo records a pre-undo checkpoint first, so the removed state can be restored.
 */
import { Command } from 'commander';
export interface UndoResult {
    readonly code: number;
    readonly message: string;
}
/** Undo the HEAD commit when it is an automatic turn commit; with yes false, only report what would be undone. */
export declare function undoLastAutoCommit(cwd: string, options: {
    yes: boolean;
}): UndoResult;
/** `omc undo [--yes]`: undo the last automatic turn commit. */
export declare function undoCommand(): Command;
