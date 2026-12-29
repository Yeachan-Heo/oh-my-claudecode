import type { PrepareContext } from '../prepare.js';
import { type VmConfig } from './plan.js';
export interface VmRunResult {
    manifestSha256: string;
    headExit: number;
    baseExit: number;
    /** Round-relative names of this exec's log files. */
    logs: {
        head: string;
        base: string;
    };
}
export interface VmRunOptions {
    roundDir: string;
    context: PrepareContext;
    config: VmConfig;
    /** Scenario script: run with sh in the head checkout and again in the base checkout. */
    scriptPath: string;
    /** Deadline for the whole round; defaults to roundDeadlineMs(config.timeoutSec). */
    deadlineMs?: number;
}
/** Runs the scenario in both checkouts of one prepared round. Protocol and VMM failures throw; the scenario's own exit codes are returned. */
export declare function runVmRound(options: VmRunOptions): Promise<VmRunResult>;
/** Refuses a file the host reads when its real path lies in a tree the PR code can write; a symlink or a /proc alias names its target. */
export declare function assertOutsideWritableTrees(label: string, path: string, roundDir: string): void;
