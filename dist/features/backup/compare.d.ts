import type { ParsedBackup } from './types.js';
/** Paths that differ between two sides, sorted. `added` is only in the second side, `removed` only in the first. */
export interface BackupDiff {
    added: string[];
    removed: string[];
    changed: string[];
}
/** The SHA-256 of every file of a checked archive, by path. */
export declare function digestsOfArchive(parsed: ParsedBackup): Map<string, string>;
/**
 * The SHA-256 of every regular file under a restored directory, by '/'-separated path. The two
 * restore bookkeeping files at the top of the directory are not part of the backup and are left out.
 * Symbolic links are not followed.
 */
export declare function digestsOfDirectory(directory: string): Map<string, string>;
export declare function diffDigests(before: Map<string, string>, after: Map<string, string>): BackupDiff;
