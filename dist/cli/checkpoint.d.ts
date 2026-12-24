/**
 * Checkpoint command - Workspace snapshot/rollback for autonomous runs.
 *
 * Thin CLI adapter only: all snapshot logic lives in
 * src/features/checkpoint/index.ts.
 */
import { Command } from 'commander';
/**
 * Returns the `checkpoint` command:
 *
 *   omc checkpoint create [--label <text>]
 *   omc checkpoint list
 *   omc checkpoint diff <id>
 *   omc checkpoint rollback [id] [--path <p>...] [--turn <n>] [--force]
 *   omc checkpoint prune
 */
export declare function checkpointCommand(): Command;
