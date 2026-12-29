/**
 * The project files the semantic index may read. Dependencies, build output, VCS and OMC state, the matches of
 * .gitignore and .omcignore, secret files, binary files and files over 1 MB never reach the embedding provider.
 * Symbolic links are not followed. Only the root .gitignore and .omcignore are read.
 */
export declare const MAX_INDEXABLE_BYTES: number;
export interface IndexableFile {
    /** Posix path relative to the project root. */
    path: string;
    absolute: string;
    mtimeMs: number;
}
interface IgnoreRule {
    regex: RegExp;
    negated: boolean;
    directoryOnly: boolean;
    /** A pattern with a slash matches the path from the root; one without matches the entry name at any depth. */
    anchored: boolean;
}
/** The rules of an ignore file, in file order. Blank lines and comments are skipped. */
export declare function parseIgnoreRules(text: string): IgnoreRule[];
/** A file or directory that vanished or cannot be read is left out of the index; the build goes on with the rest. */
export declare function isSkippableFileError(error: unknown): boolean;
/** The indexable files under `root`, sorted by path. */
export declare function listIndexableFiles(root: string): IndexableFile[];
/** The text of a file, or null when it is binary (a NUL byte in its first 8000 bytes) or over 1 MB. */
export declare function readIndexableText(absolute: string): string | null;
export {};
