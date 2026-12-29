/**
 * `omc pr-watch` command group: watch pull requests in the background and wake the session when one changes.
 * `add` and `daemon start` need OMC_PR_WATCH=1 (see features/pr-watch/daemon.ts). The other commands work with the
 * switch off, so a running daemon can still be stopped and its watches listed or removed.
 */
import { Command } from 'commander';
import { addPrWatch, removePrWatch } from '../../features/pr-watch/manage.js';
import { prWatchDaemonStatus, prWatchEnabled, startPrWatchDaemon, stopPrWatchDaemon } from '../../features/pr-watch/daemon.js';
import { listRecords, prWatchRoot } from '../../features/pr-watch/store.js';
const OFF_MESSAGE = 'omc pr-watch is off. Set OMC_PR_WATCH=1 to enable it.';
/** Runs one action and reports a failure as exit code 1. With needsSwitch, it refuses while OMC_PR_WATCH is not 1. */
async function run(action, needsSwitch) {
    if (needsSwitch && !prWatchEnabled(process.env)) {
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
        .description('Watch a pull request by URL or number, for this directory; starts the daemon if it is not running')
        .option('--session <id>', 'deliver events only to this session')
        .option('--role <role>', 'label the watch with a role')
        .action((pr, options) => run(async () => {
        const root = prWatchRoot();
        const record = await addPrWatch(pr, { cwd: process.cwd(), sessionId: options.session, role: options.role });
        console.log(`watching ${record.url}`);
        if (prWatchDaemonStatus(root).running)
            return;
        const started = startPrWatchDaemon(root, process.env);
        if (!started.success) {
            console.error(`pr-watch daemon is not running and did not start: ${started.message}`);
            process.exitCode = 1;
            return;
        }
        console.log(`${started.message}; it was not running, so add started it`);
    }, true));
    watch
        .command('list')
        .description('List the watched pull requests as JSON')
        .action(() => run(() => {
        console.log(JSON.stringify(listRecords(prWatchRoot()).map((r) => ({ url: r.url, binding: r.binding, pending: r.pending.length })), null, 2));
    }, false));
    watch
        .command('rm <pr>')
        .description('Stop watching a pull request')
        .action((pr) => run(async () => {
        const removed = await removePrWatch(pr, process.cwd());
        console.log(removed ? `stopped watching ${pr}` : `${pr} was not watched`);
    }, false));
    const daemon = watch.command('daemon').description('Run the background watcher');
    daemon
        .command('start')
        .description('Start the detached watcher')
        .action(() => run(() => {
        const result = startPrWatchDaemon(prWatchRoot(), process.env);
        console.log(result.message);
        if (!result.success)
            process.exitCode = 1;
    }, true));
    daemon
        .command('stop')
        .description('Stop the detached watcher')
        .action(() => run(() => {
        const result = stopPrWatchDaemon(prWatchRoot());
        console.log(result.message);
        if (!result.success)
            process.exitCode = 1;
    }, false));
    daemon
        .command('status')
        .description('Show whether the watcher runs')
        .action(() => run(() => {
        const status = prWatchDaemonStatus(prWatchRoot());
        console.log(status.running ? `pr-watch daemon running (pid ${status.pid})` : 'pr-watch daemon is not running');
    }, false));
    return watch;
}
