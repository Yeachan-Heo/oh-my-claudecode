import { resolve } from 'node:path';
import { emitWatchEvent } from './emit.js';
import { observeGitRepos } from './git.js';
import { DEPLOY_DRIFT_POLL_MS, observeDeployDrift } from './deploy-drift.js';
import { GITHUB_POLL_MS, createGithubState, observeGithub } from './github.js';
import { GITHUB_STATUS_POLL_MS, createStatusState, observeGithubStatus } from './statuspage.js';
import { gitStateFile } from './paths.js';
import { createTmuxState, observeTmuxPanes, sampleTmuxPanes } from './tmux.js';
import { startSubscription } from './websocket.js';
import { FatalWatchError } from './types.js';
/** Builds the watcher. Collectors run in the order they were added, one at a time. */
export function createWatcher(options, deps = {}) {
    const emit = (event) => emitWatchEvent(event, deps.notify);
    const log = deps.log ?? ((line) => console.error(line));
    const collectors = [];
    const closers = [];
    if (options.gitRepos.length > 0) {
        const repos = options.gitRepos.map((repo) => resolve(repo));
        collectors.push({
            name: 'git',
            everyMs: options.intervalMs,
            nextDueMs: 0,
            run: () => observeGitRepos(repos, gitStateFile(), emit),
        });
    }
    const tmuxState = createTmuxState();
    const samplePanes = deps.panes ?? sampleTmuxPanes;
    collectors.push({
        name: 'tmux',
        everyMs: options.intervalMs,
        nextDueMs: 0,
        run: async (nowMs) => {
            const panes = samplePanes();
            if (panes === null)
                return;
            await observeTmuxPanes(tmuxState, panes, nowMs, { staleMs: options.staleMs, keywords: options.keywords }, emit);
        },
    });
    if (options.github !== undefined) {
        const repo = options.github;
        const githubState = createGithubState();
        collectors.push({
            name: 'github',
            everyMs: GITHUB_POLL_MS,
            nextDueMs: 0,
            run: () => observeGithub(repo, githubState, emit),
        });
    }
    if (options.githubStatus === true) {
        const statusState = createStatusState();
        collectors.push({
            name: 'github-status',
            everyMs: GITHUB_STATUS_POLL_MS,
            nextDueMs: 0,
            run: () => observeGithubStatus(statusState, emit, deps.fetchFn),
        });
    }
    if (options.deployCheckout !== undefined) {
        const checkout = resolve(options.deployCheckout);
        collectors.push({
            name: 'deploy-drift',
            everyMs: DEPLOY_DRIFT_POLL_MS,
            nextDueMs: 0,
            run: () => observeDeployDrift(checkout, emit),
        });
    }
    for (const subscription of options.subscriptions ?? []) {
        const handle = startSubscription(subscription, { env: process.env, emit, log });
        closers.push(() => handle.close());
    }
    return {
        async tick(now = Date.now()) {
            for (const collector of collectors) {
                if (collector.nextDueMs > now)
                    continue;
                collector.nextDueMs = now + collector.everyMs;
                try {
                    await collector.run(now);
                }
                catch (error) {
                    if (error instanceof FatalWatchError)
                        throw error;
                    log(`[event-watch] ${collector.name}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        },
        async close() {
            for (const close of closers)
                await close();
        },
    };
}
