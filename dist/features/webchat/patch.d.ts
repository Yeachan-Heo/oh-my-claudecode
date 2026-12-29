/**
 * Reads the answer of a web chat and applies it to the repository.
 *
 * Two forms, both introduced by a line that holds only the path (relative to the
 * repository root), directly above the block:
 *   - whole file: a fenced block with the complete new content;
 *   - edit: sections `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`, inside a fence or bare.
 *
 * All blocks are read and checked before any file is written. A SEARCH text must occur
 * exactly once in the file at the moment its section applies. Paths are checked here,
 * always, not only under OMC_RESTRICT_TOOL_PATHS.
 */
export interface WebchatEdit {
    search: string;
    replace: string;
}
export type WebchatBlock = {
    kind: 'file';
    path: string;
    content: string;
} | {
    kind: 'edit';
    path: string;
    edits: WebchatEdit[];
};
export interface WebchatChange {
    path: string;
    action: 'create' | 'overwrite' | 'edit';
}
/** A fenced block that parseWebchatAnswer passed over because the line above its fence is not a path. */
export interface SkippedBlock {
    /** The 1-based line of the opening fence. */
    line: number;
    /** The line above the fence, masked, without control characters and cut to 80 characters; null when the fence is the first line. */
    above: string | null;
}
/**
 * Reads every block of an answer. A fenced block with no path line above it is prose:
 * it is not a block, and it is listed in `skipped`. A block that cannot be read (a fence never closed, a broken section)
 * is a WebchatError, so a cut-off answer changes nothing. `root` lets a bare file name
 * (such as Makefile) count as a path when that file exists.
 */
export declare function parseWebchatAnswer(text: string, options?: {
    root?: string;
}): {
    blocks: WebchatBlock[];
    skipped: SkippedBlock[];
};
/** The blocks of an answer, without the skipped list; see parseWebchatAnswer. */
export declare function parseWebchatBlocks(text: string, options?: {
    root?: string;
}): WebchatBlock[];
/** The warning that names a skipped block: its line and the line above it. */
export declare function skippedMessage(skip: SkippedBlock): string;
/**
 * Checks every block against the repository and, unless dryRun, writes the files.
 * Nothing is written when any block fails: the checks run on the text in memory first.
 */
export declare function applyWebchatBlocks(root: string, blocks: WebchatBlock[], options: {
    dryRun: boolean;
}): WebchatChange[];
