/**
 * Sandbox command - snapshot and fork isolated branches of the working tree (local_worktree provider).
 *
 * Thin CLI adapter only: the provider lives in src/features/sandbox/. Off unless OMC_SANDBOX=1 is set.
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../features/sandbox/local-worktree.js';
import { SandboxError } from '../features/sandbox/spi.js';
import { terminalText } from './commands/session-search.js';

function errorMessage(error: unknown): string {
  if (error instanceof SandboxError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

function fail(message: string): void {
  console.error(chalk.red(`Error: ${terminalText(message)}`));
  process.exitCode = 1;
}

/** Runs one subcommand behind the OMC_SANDBOX switch; a failure sets exit code 1 and prints its code. */
function run(action: () => void): void {
  if (process.env.OMC_SANDBOX !== '1') {
    fail('sandbox commands are off: set OMC_SANDBOX=1 to use them');
    return;
  }
  try {
    action();
  } catch (error) {
    fail(errorMessage(error));
  }
}

/**
 * Returns the `sandbox` command:
 *
 *   omc sandbox snapshot
 *   omc sandbox fork <snapshot-id>
 *   omc sandbox destroy <branch-id>
 *   omc sandbox release <snapshot-id>
 *   omc sandbox list
 */
export function sandboxCommand(): Command {
  const command = new Command('sandbox');
  command.description('Snapshot and fork isolated branches of the working tree (needs OMC_SANDBOX=1)');

  command
    .command('snapshot')
    .description('Snapshot the working tree (tracked and modified files, and untracked files git does not ignore)')
    .action(() => {
      run(() => {
        const snapshot = createLocalWorktreeProvider(process.cwd()).snapshot(LOCAL_WORKTREE_HANDLE, {
          target_tier: 'filesystem_only',
        });
        console.log(`Snapshot ${snapshot.snapshot_id} created.`);
        console.log(`Fork with: omc sandbox fork ${snapshot.snapshot_id}`);
      });
    });

  command
    .command('fork <snapshot-id>')
    .description('Create an isolated worktree from a snapshot')
    .action((snapshotId: string) => {
      run(() => {
        const branch = createLocalWorktreeProvider(process.cwd()).fork(snapshotId);
        console.log(`Branch ${branch.branch_isolation_id} at ${branch.location}`);
      });
    });

  command
    .command('destroy <branch-id>')
    .description('Remove a branch worktree and release its hold on the snapshot')
    .action((branchId: string) => {
      run(() => {
        const removed = createLocalWorktreeProvider(process.cwd()).destroy(branchId);
        console.log(removed ? `Branch ${branchId} destroyed.` : `Branch ${branchId} not found: nothing destroyed.`);
      });
    });

  command
    .command('release <snapshot-id>')
    .description('Release the parent hold on a snapshot; it is removed once no branch holds it')
    .action((snapshotId: string) => {
      run(() => {
        const released = createLocalWorktreeProvider(process.cwd()).release(snapshotId);
        console.log(released ? `Snapshot ${snapshotId} released.` : `Snapshot ${snapshotId} not found or not held by the parent: nothing released.`);
      });
    });

  command
    .command('list')
    .description('List snapshots and branches')
    .action(() => {
      run(() => {
        const { snapshots, branches } = createLocalWorktreeProvider(process.cwd()).list();
        if (snapshots.length === 0 && branches.length === 0) {
          console.log('No sandbox snapshots or branches.');
          return;
        }
        for (const snapshot of snapshots) {
          console.log(`snapshot ${chalk.bold(terminalText(snapshot.snapshot_id))}  ${terminalText(snapshot.fidelity_tier)}`);
        }
        for (const branch of branches) {
          console.log(`branch ${terminalText(branch.branch_isolation_id)}  from ${terminalText(branch.snapshot_id)}  ${terminalText(branch.location)}`);
        }
      });
    });

  return command;
}
