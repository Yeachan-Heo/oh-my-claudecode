import type { WatchEmit } from './git.js';
import { type WatchEvent } from './types.js';
/** Polling interval of the GitHub observer. */
export declare const GITHUB_POLL_MS = 60000;
export type GhExec = (args: string[]) => Promise<string>;
/**
 * What the observer saw last. `started` is false until the first poll succeeds.
 * `prs` holds each pull request's state once seen, also after it leaves the list, so it is never reported as new twice.
 * `runs` holds `startedAt:state` per run, so a re-run of a finished run is a change.
 * `open` holds the runs that were not completed, or whose end nothing delivered, at the last poll; one that leaves
 * the list is read again by id, because the list only holds the newest runs.
 */
export interface GithubState {
    started: boolean;
    prs: Map<number, string>;
    runs: Map<number, string>;
    open: Set<number>;
    /** When the last successful poll started. A pull request the previous window did not hold is reported only for a transition within the slack before it. */
    readAtMs: number;
}
export declare function createGithubState(): GithubState;
/** Runs the gh CLI with fixed arguments; no shell, no token in the arguments. */
export declare function runGh(args: string[]): Promise<string>;
/** A run's state: its conclusion once it has completed, otherwise its status. */
export declare function runState(status: string, conclusion: string | null | undefined): string;
/**
 * One poll of pull requests and workflow runs. The first successful poll is a
 * baseline. A later state change, or a new item, is reported with an id that
 * the webhook listener derives the same way.
 */
export declare function observeGithub(repo: string, state: GithubState, emit: WatchEmit, ghExec?: GhExec): Promise<void>;
/**
 * The event a GitHub webhook stands for, with the same id the polling observer
 * uses for that transition. Null for other webhook kinds, for pull request
 * actions that do not change the state, and for malformed bodies.
 */
export declare function githubWebhookEvent(eventName: string | undefined, body: unknown): WatchEvent | null;
