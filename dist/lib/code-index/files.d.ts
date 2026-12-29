/**
 * The files of the code index: the tracked and untracked files of the git repository that git does not ignore, up to
 * 1 MB each. Reads only the names and the stat of each file; the content is read when a file is parsed.
 */
export declare const CODE_INDEX_MAX_BYTES: number;
export interface ListedFile {
    /** Posix path relative to the repository root. */
    path: string;
    size: number;
    mtimeMs: number;
}
/**
 * The indexable files of the repository at root, sorted by path. Throws when root is not a git repository, and when git
 * lists more than maxEntries names: the names are counted before any file is stat-ed.
 */
export declare function listCodeFiles(root: string, maxEntries?: number): ListedFile[];
