/**
 * Scheduler of the offline tuners, without a daemon: a session start with the tuner on starts one detached child that runs
 * all tuners, when the last run is at least a day old and no OMC session was active in the last 30 minutes.
 */
import { type SpawnOptions } from 'node:child_process';
import { type TunerState } from './state.js';
export declare const IDLE_MS: number;
export interface TunerSpawnChild {
    on(event: 'error', listener: () => void): unknown;
    unref(): unknown;
}
export type TunerSpawn = (command: string, args: string[], options: SpawnOptions) => TunerSpawnChild;
/**
 * Whether a scheduled run starts now. `sessionsMtimeMs` is the newest activity of the other OMC sessions (undefined when none).
 */
export declare function isTunerDue({ state, now, sessionsMtimeMs }: {
    state: TunerState;
    now: number;
    sessionsMtimeMs?: number;
}): boolean;
/**
 * Starts the scheduled run in the background when it is due. Returns true when a child was started.
 */
export declare function scheduleTunerRun({ directory, sessionId, now, env, spawnFn, }: {
    directory: string;
    /** The session that starts the run; its own activity does not keep the run back. */
    sessionId?: string;
    now?: number;
    env?: NodeJS.ProcessEnv;
    spawnFn?: TunerSpawn;
}): boolean;
