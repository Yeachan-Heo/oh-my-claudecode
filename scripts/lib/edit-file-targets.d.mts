/** Types of edit-file-targets.mjs: the paths that an edit_file call writes, for the write guards. */

export function isEditFileTool(toolName: unknown): boolean;

/** The paths that the input text of an edit_file call names, in order. */
export function editFileTargets(text: string): string[];
