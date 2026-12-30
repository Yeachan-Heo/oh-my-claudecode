import { Command } from 'commander';
import { type SpawnFn } from '../../features/event-watch/daemon.js';
export interface EventWatchOptions {
    git: string[];
    interval: string;
    gh?: string;
    ghStatus?: boolean;
    staleMin: string;
    deployDrift?: string;
    foreground?: boolean;
}
export interface EventWatchDeps {
    spawn?: SpawnFn;
    /** Returns why gh cannot poll, or undefined when it can. Defaults to `gh auth status`. */
    checkGh?: () => string | undefined;
}
/**
 * `omc event-watch` command. Off unless OMC_EVENT_WATCH=1. With no action the
 * watcher runs in the foreground; `start` detaches it unless --foreground is given.
 */
export declare function eventWatchCommand(): Command;
/** Runs one `omc event-watch` action and returns the process exit code. */
export declare function runEventWatch(action: string | undefined, options: EventWatchOptions, deps?: EventWatchDeps): Promise<number>;
