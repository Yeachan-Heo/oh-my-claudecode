/**
 * Apply an LSP WorkspaceEdit to files on disk (opt-in, see lspApplyEnabled).
 *
 * Every target is validated and its new content computed before anything is
 * written. Writes go through atomicWriteBatchSync. That is not a multi-file
 * transaction: a crash between renames can leave a prefix of the batch applied.
 *
 * Positions are read as UTF-16 code units, the LSP default encoding.
 */
import type { WorkspaceEdit } from './client.js';
/** Set OMC_LSP_APPLY=1 to let LSP tools write edits to disk. Default off. */
export declare function lspApplyEnabled(): boolean;
export interface ApplyWorkspaceEditOptions {
    /** Edited files must resolve inside this directory (host path). */
    workspaceRoot: string;
    /** Text the server read for the document, or undefined when the server does not hold it open. */
    openText: (filePath: string) => string | undefined;
}
export interface AppliedWorkspaceEdit {
    /** Real paths of the files that were written. */
    files: string[];
    /** Number of text edits applied across those files. */
    edits: number;
}
/**
 * Apply a WorkspaceEdit to files on disk. Throws `refused: ...` before writing
 * anything when a file or edit is not allowed.
 */
export declare function applyWorkspaceEdit(edit: WorkspaceEdit, options: ApplyWorkspaceEditOptions): AppliedWorkspaceEdit;
