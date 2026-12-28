import type { ParsedBackup } from './types.js';
/** `verified`: the receipt exists. `incomplete`: a restore began and left no receipt. `absent`: no restore began here. */
export type RestoreState = 'verified' | 'incomplete' | 'absent';
/** Whether `path` is `root` or lies inside it, after both are resolved. */
export declare function isSameOrInside(path: string, root: string): boolean;
/**
 * The absolute path with its symbolic links resolved, for a path that may not exist yet: the nearest
 * existing ancestor is resolved and the rest of the path is appended. A dangling link is not
 * skipped, so its resolution fails rather than letting a write follow it.
 */
export declare function resolveThroughLinks(path: string): string;
/**
 * Refuses a restore destination that is the active state root or inside it, or that exists
 * and is not an empty directory. A destination that does not exist yet is allowed.
 */
export declare function checkRestoreDestination(destination: string, activeRoot: string): void;
/**
 * Writes the files of a checked archive under `destination`. The intent file is written before the
 * first file, so a restore that stops part way is reported as incomplete. Every file is read back
 * and its SHA-256 compared with the archive before any mode is applied; only then is the receipt
 * written.
 */
export declare function restoreBackupFiles(destination: string, parsed: ParsedBackup): void;
/** The state of the restore that wrote `directory`, read from its intent and receipt files. */
export declare function restoreState(directory: string): RestoreState;
