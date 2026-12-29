/**
 * Run directory and call ledger for `omc refine`.
 *
 * A run lives in <runsRoot>/<run-id>/: the original copy, the frozen rubric (rubric.json, rubric.lock), run.json,
 * calls.jsonl (one row per reserved judge pair, two calls each), iterations.jsonl (one row per scored round) and
 * rubric-corrections.jsonl. Every limit is absolute: the deadline is fixed at init, and the call budget is checked
 * when a pair is reserved, before any model is called. Reading status never reserves or calls anything.
 */
import { type Rubric } from '../../scripts/rubric-score.mjs';
export declare const CALLS_FILE = "calls.jsonl";
export declare const ITERATIONS_FILE = "iterations.jsonl";
export declare const BORDA_FILE = "borda.jsonl";
export declare const CORRECTIONS_FILE = "rubric-corrections.jsonl";
export declare const CALLS_PER_PAIR = 2;
export declare const READ_ONLY_JUDGES: readonly string[];
export type StopReason = 'target_met' | 'rounds' | 'stall' | 'budget' | 'time' | 'stopped' | 'borda-converged' | 'borda-ceiling';
export interface RunRecord {
    runId: string;
    dir: string;
    target: string;
    originalFile: string;
    originalSha256: string;
    profile: string;
    goal: number;
    maxRounds: number;
    maxMinutes: number;
    maxCalls: number;
    reviewOnly: boolean;
    judges: string[];
    createdAt: string;
    deadline: string;
    rubricSha256: string;
    rubricVersion: number;
    rescoreRequired: string[];
    stop?: {
        reason: StopReason;
        at: string;
    };
}
export interface RunStatus {
    runId: string;
    dir: string;
    profile: string;
    goal: number;
    rubricSha256: string;
    rubricVersion: number;
    judges: string[];
    maxRounds: number;
    maxCalls: number;
    callsUsed: number;
    callsRemaining: number;
    rounds: number;
    deadline: string;
    minutesRemaining: number;
    rescoreRequired: string[];
    stop?: {
        reason: StopReason;
        at: string;
    };
}
export declare class RefineError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export interface InitOptions {
    runsRoot: string;
    target: string;
    profile: string;
    goal?: number;
    maxRounds?: number;
    maxMinutes?: number;
    maxCalls?: number;
    reviewOnly?: boolean;
    judges?: string[];
    now?: Date;
}
export declare function appendRow(dir: string, file: string, row: object): void;
export declare function readRows<T>(dir: string, file: string): T[];
export declare function loadRun(dir: string): RunRecord;
export declare function loadRunRubric(dir: string): Rubric;
/** Throws rubric-changed when the rubric differs from the frozen one. A correction is the only way to change it. */
export declare function assertRubricUnchanged(dir: string, rubric: Rubric): void;
export declare function initRun(options: InitOptions): RunRecord;
export declare function stopRun(dir: string, reason: StopReason, now?: Date): RunRecord;
/**
 * Reserves the two calls of one judge pair. Refuses a repeated pair id, a stopped run, a run past its deadline,
 * and a pair that would exceed the call budget; the last three also stop the run. Nothing is sent to a model here.
 */
export declare function beginPair(dir: string, pairId: string, now?: Date): void;
/** Whether beginPair reserved this pair (judge calls are paid for only through a reservation). */
export declare function isPairReserved(dir: string, pairId: string): boolean;
export declare function runStatus(dir: string, now?: Date): RunStatus;
export interface CorrectionOptions {
    prevSha256: string;
    reason: string;
    rubric: Rubric;
    now?: Date;
}
/**
 * Replaces the frozen rubric with a new version. The previous version is kept as rubric-vN.json. The original, and
 * the kept best candidate if there is one, must be scored again under the new version before they count.
 */
export declare function correctRubric(dir: string, options: CorrectionOptions): RunRecord;
export declare function clearRescore(dir: string, item: 'original' | 'best'): void;
