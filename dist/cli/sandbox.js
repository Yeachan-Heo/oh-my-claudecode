/**
 * Sandbox command - snapshot and fork isolated branches of the working tree (local_worktree provider).
 *
 * Thin CLI adapter only: the provider lives in src/features/sandbox/. Off unless OMC_SANDBOX=1 is set.
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { LOCAL_WORKTREE_HANDLE, createLocalWorktreeProvider } from '../features/sandbox/local-worktree.js';
import { mergeIntoMainTree } from '../features/sandbox/merge.js';
import { SandboxError } from '../features/sandbox/spi.js';
import { terminalText } from '../lib/terminal-text.js';
function errorMessage(error) {
    if (error instanceof SandboxError)
        return `${error.code}: ${error.message}`;
    return error instanceof Error ? error.message : String(error);
}
/** Prints a failure: the first line after `Error:`, each further line as it is, so undo commands can be copied as they are. */
function fail(message) {
    const [first, ...rest] = message.split('\n').map((line) => terminalText(line));
    console.error(chalk.red(`Error: ${first}`));
    for (const line of rest)
        console.error(line);
    process.exitCode = 1;
}
/** Runs one subcommand behind the OMC_SANDBOX switch; a failure sets exit code 1 and prints its code. */
function run(action) {
    if (process.env.OMC_SANDBOX !== '1') {
        fail('sandbox commands are off: set OMC_SANDBOX=1 to use them');
        return;
    }
    try {
        action();
    }
    catch (error) {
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
 *   omc sandbox merge <branch-id|worktree-path>
 *   omc sandbox list
 */
export function sandboxCommand() {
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
        .action((snapshotId) => {
        run(() => {
            const branch = createLocalWorktreeProvider(process.cwd()).fork(snapshotId);
            console.log(`Branch ${branch.branch_isolation_id} at ${branch.location}`);
        });
    });
    command
        .command('destroy <branch-id>')
        .description('Remove a branch worktree and release its hold on the snapshot')
        .action((branchId) => {
        run(() => {
            const removed = createLocalWorktreeProvider(process.cwd()).destroy(branchId);
            console.log(removed ? `Branch ${branchId} destroyed.` : `Branch ${branchId} not found: nothing destroyed.`);
        });
    });
    command
        .command('release <snapshot-id>')
        .description('Release the parent hold on a snapshot; it is removed once no branch holds it')
        .action((snapshotId) => {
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
    command
        .command('merge <source>')
        .description('Merge a branch or worktree into the main working tree: its change from its base, applied with git apply --3way')
        .action((source) => {
        run(() => {
            const result = mergeIntoMainTree(process.cwd(), source, (plan) => {
                console.log(`Merging ${plan.files.length} path(s) from ${terminalText(plan.source)} into the main tree:`);
                for (const file of plan.files)
                    console.log(`  ${terminalText(file)}`);
                console.log(`Snapshot of the main tree before the merge: ${plan.snapshot_id}`);
                console.log('To undo, run these commands:');
                for (const command of plan.undo)
                    console.log(`  ${terminalText(command)}`);
            });
            if (result.outcome === 'nothing') {
                console.log(`Nothing to merge: ${terminalText(result.source)} has no change from its base.`);
                return;
            }
            if (result.outcome === 'merged') {
                console.log(`Merged ${result.files.length} path(s) into the main tree, unstaged.`);
                return;
            }
            console.error(chalk.red(`Conflict in ${result.conflicts.length} path(s); the main tree keeps the conflict markers:`));
            for (const file of result.conflicts)
                console.error(`  ${terminalText(file)}`);
            console.error(`The source worktree ${terminalText(result.source)} is kept.`);
            console.error('To return the main tree to its state before the merge, run the undo commands printed above.');
            process.exitCode = 1;
        });
    });
    return command;
}
