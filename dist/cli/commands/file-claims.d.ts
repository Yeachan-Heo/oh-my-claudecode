/**
 * `omc locks`: the file edit claims of parallel agents (OMC_FILE_LOCKS=1).
 *   omc locks list                      every claim, its owner, and whether the owner is live
 *   omc locks release <path> [--force]  remove the claim of a file; a live owner is kept unless --force
 */
import { Command } from 'commander';
export interface LocksOptions {
    /** Project directory; the current directory by default. */
    directory?: string;
}
/** Runs `omc locks list`: one line per claim. Returns the exit code. */
export declare function listLocks(options?: LocksOptions): number;
export interface ReleaseLockOptions extends LocksOptions {
    /** Remove the claim even while its owner is live. */
    force?: boolean;
}
/** Runs `omc locks release <path>`. Returns the exit code: 1 when a live owner keeps the claim. */
export declare function releaseLock(filePath: string, options?: ReleaseLockOptions): number;
/** The `omc locks` command group. */
export declare function locksCommand(): Command;
