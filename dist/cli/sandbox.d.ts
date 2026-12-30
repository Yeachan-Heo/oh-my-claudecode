/**
 * Sandbox command - snapshot and fork isolated branches of the working tree (local_worktree provider).
 *
 * Thin CLI adapter only: the provider lives in src/features/sandbox/. Off unless OMC_SANDBOX=1 is set.
 */
import { Command } from 'commander';
/**
 * Returns the `sandbox` command:
 *
 *   omc sandbox snapshot
 *   omc sandbox fork <snapshot-id>
 *   omc sandbox destroy <branch-id>
 *   omc sandbox release <snapshot-id>
 *   omc sandbox merge <branch-id|worktree-path>
 *   omc sandbox list
 */
export declare function sandboxCommand(): Command;
