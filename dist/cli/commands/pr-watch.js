/**
 * `omc pr-watch` command group: watch pull requests in the background and wake the session when one changes.
 * Off unless OMC_PR_WATCH=1; see features/pr-watch/daemon.ts.
 */
import { Command } from 'commander';
import { addPrWatch, removePrWatch } from '../../features/pr-watch/manage.js';
import { prWatchDaemonStatus, prWatchEnabled, startPrWatchDaemon, stopPrWatchDaemon } from '../../features/pr-watch/daemon.js';
import { listRecords, prWatchRoot } from '../../features/pr-watch/store.js';
const OFF_MESSAGE = 'omc pr-watch is off. Set OMC_PR_WATCH=1 to enable it.';
/** Runs one action: refuses while the switch is off and reports a failure as exit code 1. */
async function guarded(action) {
    if (!prWatchEnabled(process.env)) {
        console.error(OFF_MESSAGE);
        process.exitCode = 1;
        return;
    }
    try {
        await action();
    }
    catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    }
}
export function prWatchCommand() {
    const watch = new Command('pr-watch');
    watch.description('Watch pull requests and wake the session when one changes (needs OMC_PR_WATCH=1)');
    watch
        .command('add <pr>')
        .description('Watch a pull request by URL or number, for this directory')
        .option('--session <id>', 'deliver events only to this session')
        .option('--role <role>', 'label the watch with a role')
        .action((pr, options) => guarded(async () => {
        const record = await addPrWatch(pr, { cwd: process.cwd(), sessionId: options.session, role: options.role });
        console.log(`watching ${record.url}`);
    }));
    watch
        .command('list')
        .description('List the watched pull requests as JSON')
        .action(() => guarded(() => {
        console.log(JSON.stringify(listRecords(prWatchRoot()).map((r) => ({ url: r.url, binding: r.binding, pending: r.pending.length })), null, 2));
    }));
    watch
        .command('rm <pr>')
        .description('Stop watching a pull request')
        .action((pr) => guarded(async () => {
        const removed = await removePrWatch(pr, process.cwd());
        console.log(removed ? `stopped watching ${pr}` : `${pr} was not watched`);
    }));
    const daemon = watch.command('daemon').description('Run the background watcher');
    daemon
        .command('start')
        .description('Start the detached watcher')
        .action(() => guarded(() => {
        const result = startPrWatchDaemon(prWatchRoot(), process.env);
        console.log(result.message);
        if (!result.success)
            process.exitCode = 1;
    }));
    daemon
        .command('stop')
        .description('Stop the detached watcher')
        .action(() => guarded(() => {
        const result = stopPrWatchDaemon(prWatchRoot());
        console.log(result.message);
        if (!result.success)
            process.exitCode = 1;
    }));
    daemon
        .command('status')
        .description('Show whether the watcher runs')
        .action(() => guarded(() => {
        const status = prWatchDaemonStatus(prWatchRoot());
        console.log(status.running ? `pr-watch daemon running (pid ${status.pid})` : 'pr-watch daemon is not running');
    }));
    return watch;
}
