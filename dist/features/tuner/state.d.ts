/**
 * Switch, limits and pause of the offline tuners. The state is one file per project, next to the other OMC state:
 * <omcRoot>/state/tuner.json. The tuners are off until `omc tune on` writes mode "on".
 */
import { type FileLockHandle } from '../../lib/file-lock.js';
export type TunerName = 'skills' | 'preferences';
export type TunerMode = 'on' | 'off';
export interface TunerState {
    mode: TunerMode;
    /** Epoch ms until which the model calls are paused after a provider limit error. */
    pausedUntil?: number;
    /** Epoch ms of each model call of a tuner in the last 24 hours. */
    calls: Record<TunerName, number[]>;
    /** Epoch ms of the last run, manual or scheduled. */
    lastRunAt?: number;
    /** Epoch ms of the last skill tuning attempt, by skill name. */
    skillTunedAt: Record<string, number>;
    /** Skill activations that a tuning has used: the count of skill_activated events by skill name and session. */
    skillActivations?: Record<string, Record<string, number>>;
}
export declare const DAY_MS: number;
export declare const PAUSE_MS: number;
export declare const DEFAULT_DAILY_CALLS = 10;
export declare function emptyTunerState(): TunerState;
/**
 * The project root of the tuners: the anchor the session hooks use (the git worktree root, or the literal git top-level under
 * OMC_STATE_DIR), then the project memory root. Every directory of one repository gives the same root, so a run from a
 * subdirectory reads and writes the state and the project memory of the repository root.
 */
export declare function tunerProjectRoot(directory: string): string;
export declare function tunerStatePath(directory: string): string;
export declare function tunerLockPath(directory: string): string;
export declare function readTunerState(directory: string): TunerState;
export declare function writeTunerState(directory: string, state: TunerState): void;
export declare function setTunerMode(directory: string, mode: TunerMode): void;
export declare function isTunerOn(directory: string): boolean;
export declare function dailyCallLimit(): number;
export declare function callsInDay(state: TunerState, tuner: TunerName, now: number): number[];
export declare function acquireTunerLock(directory: string): FileLockHandle | null;
export declare function releaseTunerLock(handle: FileLockHandle): void;
export declare function formatTunerStatus(directory: string, now?: number): string[];
