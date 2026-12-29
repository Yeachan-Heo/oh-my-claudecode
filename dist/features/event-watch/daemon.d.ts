import { type WatchDeps, type WatchOptions } from './loop.js';
import type { SubscriptionState } from './websocket.js';
export interface DaemonRecord {
    pid: number;
    startedAt: string;
    /** Start identity of the pid (getProcessStartIdentitySync); absent where the platform has none. */
    processStartIdentity?: string;
}
/** Starts a detached child from argv and returns its pid. */
export type SpawnFn = (argv: string[]) => number;
/** The detached daemon's stdout and stderr. */
export declare function eventWatchLogFile(): string;
/** The websocket subscription states recorded by the running daemon, keyed by subscription name. */
export declare function subscriptionStates(): Record<string, SubscriptionState>;
export declare function isProcessAlive(pid: number): boolean;
/** The record of a live daemon, or null. A record whose process is gone or was replaced by another one is ignored. */
export declare function runningDaemon(): DaemonRecord | null;
/** Starts the watcher in the background unless a live daemon exists. */
export declare function startBackground(argv: string[], spawnFn?: SpawnFn): {
    status: 'started' | 'already-running';
    pid: number;
};
/** SIGTERM to the live daemon and removal of its record. */
export declare function stopBackground(): 'stopped' | 'not-running';
/**
 * Runs the watcher in this process until SIGINT or SIGTERM. A fatal collector
 * error (for example gh not logged in) ends the run with exit code 1.
 */
export declare function runForeground(options: WatchOptions, deps?: WatchDeps): Promise<number>;
