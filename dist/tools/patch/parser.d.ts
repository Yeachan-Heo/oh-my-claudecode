/**
 * Parser for the apply_patch grammar. The grammar follows the ApplyPatch description of letta-code
 * (src/tools/descriptions/ApplyPatch.md, Apache-2.0) and the apply_patch prompt of oh-my-pi
 * (crates/edit/prompts/apply_patch.md, MIT). It only reads the syntax; hunks are matched against files in apply.ts.
 */
/** Most file operations one patch may hold. */
export declare const MAX_PATCH_OPERATIONS = 64;
/** Largest patch text, in UTF-8 bytes. */
export declare const MAX_PATCH_BYTES: number;
/** A patch that cannot be read or applied. The message says what is wrong and, for syntax, on which line. */
export declare class PatchError extends Error {
    constructor(message: string);
}
/** One line of a hunk: `context` is in the file and in the new text, `remove` only in the file, `add` only in the new text. */
export interface HunkLine {
    kind: 'context' | 'remove' | 'add';
    text: string;
}
export interface PatchHunk {
    /** Text after `@@`; absent for a hunk without a header. */
    header?: string;
    /** The lines of the hunk in patch order. */
    lines: HunkLine[];
    /** The hunk ends at the end of the file. */
    eof: boolean;
    /** Line of the patch that starts the hunk, 1-based. */
    line: number;
}
export type PatchOperation = {
    kind: 'add';
    path: string;
    lines: string[];
} | {
    kind: 'delete';
    path: string;
} | {
    kind: 'update';
    path: string;
    moveTo?: string;
    hunks: PatchHunk[];
};
/** Parses a whole patch. Throws PatchError on a syntax error, on too many operations, or on a patch over 1 MiB. */
export declare function parsePatch(input: string): PatchOperation[];
