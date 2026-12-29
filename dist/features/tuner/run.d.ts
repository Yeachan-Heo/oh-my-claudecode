/**
 * One run of the tuners, started by `omc tune run` (manual) or by the scheduler (scheduled).
 */
export type RunTarget = 'all' | 'skills' | 'preferences';
export type RunResult = {
    status: 'off';
} | {
    status: 'ran';
    calls: number;
    lines: string[];
};
/**
 * Runs the named tuners now. With the tuner off nothing starts and no model is called.
 */
export declare function runTuner({ directory, target, now }: {
    directory: string;
    target: RunTarget;
    now?: number;
}): Promise<RunResult>;
/**
 * The scheduled run: every tuner of the project. Started by the scheduler in a detached child (see schedule.ts).
 */
export declare function runScheduledTuner(directory: string): Promise<RunResult>;
