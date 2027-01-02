/**
 * Checkpoint command - Workspace snapshot/rollback for autonomous runs.
 *
 * Thin CLI adapter only: all snapshot logic lives in
 * src/features/checkpoint/index.ts.
 */

import { Command, InvalidArgumentError } from 'commander';
import chalk from 'chalk';
import {
  autoCheckpointLimits,
  CheckpointError,
  checkpointIdForTurn,
  createCheckpoint,
  diffCheckpoint,
  isWorktreeDirty,
  listCheckpoints,
  pruneCheckpoints,
  pruneWorkPoints,
  rollbackToCheckpoint,
} from '../features/checkpoint/index.js';

function errorMessage(error: unknown): string {
  if (error instanceof CheckpointError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

function fail(message: string, code: number): void {
  console.error(chalk.red(`Error: ${message}`));
  process.exitCode = code;
}

/** With OMC_AUTO_CHECKPOINT=1 the snapshots of a directory outside git live in the shadow repository. */
function shadowFallback(): boolean {
  return process.env.OMC_AUTO_CHECKPOINT === '1';
}

/** Turn of an automatic checkpoint label (`auto t<N> ...`), or '-' for other labels. */
function turnOf(label: string): string {
  const match = /^auto t(\d+) /.exec(label);
  return match ? `t${match[1]}` : '-';
}

/**
 * Names the untracked files a rollback left in place: the checkpoint leaves them out, so the rollback never removes them. A file left out for its
 * size gets the advice to run git add. A possible secret gets none: it is named apart, and a tracked one is no longer in the index.
 */
function printKept(kept: readonly string[], keptSecrets: readonly string[]): void {
  const secrets = new Set(keptSecrets);
  const sized = kept.filter((path) => !secrets.has(path));
  if (sized.length > 0) {
    console.log('Left in place (the checkpoint leaves them out for their size, so the rollback does not remove them). In a git repository, one that was staged or committed is no longer in the index; run git add to track it again:');
    for (const path of sized) console.log(`  ${path}`);
  }
  if (keptSecrets.length > 0) {
    console.log('Left in place as possible secrets (the checkpoint does not hold them, so the rollback does not remove them). A tracked one is no longer in the index:');
    for (const path of keptSecrets) console.log(`  ${path}`);
  }
}

function collectPath(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parseTurn(value: string): number {
  const turn = Number(value);
  if (!Number.isInteger(turn) || turn < 1) throw new InvalidArgumentError(`--turn must be a positive integer, got "${value}"`);
  return turn;
}

/**
 * Returns the `checkpoint` command:
 *
 *   omc checkpoint create [--label <text>]
 *   omc checkpoint list
 *   omc checkpoint diff <id>
 *   omc checkpoint rollback [id] [--path <p>...] [--turn <n>] [--force]
 *   omc checkpoint prune
 */
export function checkpointCommand(): Command {
  const command = new Command('checkpoint');
  command.description('Snapshot and restore the working tree (git shadow commits)');

  command
    .command('create')
    .description('Snapshot the working tree (tracked, modified, and untracked files)')
    .option('--label <text>', 'Human-readable label', 'manual')
    .action((options: { label: string }) => {
      try {
        // Same time limit as the background warm-up of a timed-out automatic snapshot, which this command is suggested for. Outside git it
        // writes to the shadow repository that list and rollback read, so the same switch applies.
        const id = createCheckpoint(process.cwd(), options.label, { gitTimeoutMs: 5 * 60_000, shadowFallback: shadowFallback() });
        console.log(
          `Checkpoint ${chalk.bold(id)} created${options.label ? ` (${options.label})` : ''}.`,
        );
        console.log(`Restore with: omc checkpoint rollback ${id}`);
      } catch (error) {
        fail(errorMessage(error), error instanceof CheckpointError ? error.exitCode : 1);
      }
    });

  command
    .command('list')
    .description('List checkpoints (oldest first), with the turn of automatic ones')
    .action(() => {
      try {
        const entries = listCheckpoints(process.cwd(), { shadowFallback: shadowFallback() });
        if (entries.length === 0) {
          console.log('No checkpoints.');
          return;
        }
        for (const entry of entries) {
          console.log(`${chalk.bold(entry.id)}  ${entry.createdAt}  ${turnOf(entry.label)}  ${entry.label}`);
        }
      } catch (error) {
        fail(errorMessage(error), error instanceof CheckpointError ? error.exitCode : 1);
      }
    });

  command
    .command('diff <id>')
    .description('List the paths that differ between a checkpoint and the working tree')
    .action((id: string) => {
      try {
        const changes = diffCheckpoint(process.cwd(), id, { shadowFallback: shadowFallback() });
        if (changes.length === 0) {
          console.log('No differences.');
          return;
        }
        for (const change of changes) {
          console.log(`${change.status}  ${change.path}`);
        }
      } catch (error) {
        fail(errorMessage(error), error instanceof CheckpointError ? error.exitCode : 1);
      }
    });

  command
    .command('rollback [id]')
    .description('Restore the working tree from a checkpoint; a pre-rollback point is kept first')
    .option('--path <p>', 'Restore only this path (repeatable)', collectPath, [])
    .option('--turn <n>', 'Use the first automatic checkpoint of this turn', parseTurn)
    .option('--session <id>', 'Session of --turn, required when several sessions have that turn')
    .option('--force', 'Required when the working tree has uncommitted changes (whole-tree rollback)', false)
    .action((id: string | undefined, options: { path: string[]; turn?: number; session?: string; force: boolean }) => {
      try {
        if (id !== undefined && options.turn !== undefined) {
          throw new CheckpointError('give either <id> or --turn, not both');
        }
        if (options.session !== undefined && options.turn === undefined) {
          throw new CheckpointError('--session applies to --turn only');
        }
        const cwd = process.cwd();
        const shadow = shadowFallback();
        const target = options.turn !== undefined
          ? checkpointIdForTurn(cwd, options.turn, { shadowFallback: shadow, session: options.session })
          : id;
        if (target === undefined) throw new CheckpointError('give a checkpoint <id> or --turn <n>');

        if (options.path.length > 0) {
          const result = rollbackToCheckpoint(cwd, target, options.force, { paths: options.path, shadowFallback: shadow });
          console.log(`Restored ${options.path.length} path(s) from ${chalk.bold(target)}.`);
          printKept(result.kept, result.keptSecrets);
          return;
        }
        const dirty = isWorktreeDirty(cwd, { shadowFallback: shadow });
        const result = rollbackToCheckpoint(cwd, target, options.force, { shadowFallback: shadow });
        console.log(
          dirty
            ? `Rolled back to ${chalk.bold(target)} (uncommitted changes were discarded).`
            : `Rolled back to ${chalk.bold(target)}.`,
        );
        printKept(result.kept, result.keptSecrets);
      } catch (error) {
        fail(errorMessage(error), error instanceof CheckpointError ? error.exitCode : 1);
      }
    });

  command
    .command('prune')
    .description('Remove automatic checkpoints beyond OMC_AUTO_CHECKPOINT_KEEP or older than OMC_AUTO_CHECKPOINT_DAYS')
    .action(() => {
      try {
        const removed = pruneCheckpoints(process.cwd(), { prefix: 'auto ', ...autoCheckpointLimits(), shadowFallback: shadowFallback() })
          + pruneWorkPoints(process.cwd(), { shadowFallback: shadowFallback() });
        console.log(`Removed ${removed} automatic checkpoint(s).`);
      } catch (error) {
        fail(errorMessage(error), error instanceof CheckpointError ? error.exitCode : 1);
      }
    });

  return command;
}
