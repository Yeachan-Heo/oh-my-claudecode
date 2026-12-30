import { type NotifyLike } from './emit.js';
import type { SubscriptionConfig } from './config.js';
import { type PaneSample } from './tmux.js';
export interface WatchOptions {
    /** Repositories polled for new commits and branch changes. */
    gitRepos: readonly string[];
    /** Polling interval of the git and tmux observers. */
    intervalMs: number;
    /** A tmux pane whose tail is unchanged this long is reported as tmux-stale. */
    staleMs: number;
    /** Words that report a new tmux tail line. */
    keywords: readonly string[];
    /** owner/repo polled with the gh CLI for pull requests and workflow runs. */
    github?: string;
    /** Poll the public GitHub status page for the Actions component. */
    githubStatus?: boolean;
    /** Websocket subscriptions from `eventWatch.subscriptions`. */
    subscriptions?: readonly SubscriptionConfig[];
    /** Checkout compared with the cached plugin for deploy drift. */
    deployCheckout?: string;
}
export interface WatchDeps {
    /** Notification sink; defaults to the real `notify`. */
    notify?: NotifyLike;
    /** Pane sampler; defaults to the tmux server. Returns null when tmux is not available. */
    panes?: () => PaneSample[] | null;
    /** HTTP client for the status page; defaults to the global fetch. */
    fetchFn?: typeof fetch;
    /** Diagnostic lines for failed collector runs. */
    log?: (line: string) => void;
}
export interface Watcher {
    /** Runs every collector whose interval has passed at `now`. A FatalWatchError is rethrown. */
    tick(now?: number): Promise<void>;
    close(): Promise<void>;
}
/** Builds the watcher. Collectors run in the order they were added, one at a time. */
export declare function createWatcher(options: WatchOptions, deps?: WatchDeps): Watcher;
