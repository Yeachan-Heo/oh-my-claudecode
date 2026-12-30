import { type OperateState } from './state.js';
export declare const DEFAULT_POLL_MS = 30000;
/**
 * How long a delivered resume sequence counts. A limit screen that is still shown after this long gets the sequence
 * again. The record stays when the screen goes: a limit back within this time is not answered again.
 */
export declare const RESUME_RETRY_MS: number;
/**
 * Fixed repair texts. They carry no mode keyword: the pane receives them as a prompt, and the keyword detector
 * would otherwise activate a mode from them.
 */
export declare const REPAIR_PROMPTS: {
    readonly stalled: "Continue the goal from where you stopped. Check what is left and finish it.";
    readonly api_error: "The last request failed. Retry the step you were on, then continue the goal.";
    readonly context_full: "/compact";
    readonly pane_dead: "The session was restarted. Continue the goal from where it stopped.";
};
export interface FinalizeConfig {
    commands?: unknown[];
    requirePr?: boolean;
    requireReview?: boolean;
}
export interface OperateClock {
    now(): number;
    sleep(ms: number): Promise<void>;
}
export interface RunOperateOptions {
    cwd: string;
    omcRoot: string;
    /** The `finalize` section of the project config, or null when there is none. */
    finalizeConfig: FinalizeConfig | null;
    clock?: OperateClock;
    pollMs?: number;
}
export declare function startPrompt(goal: string): string;
/** The repair prompt for a completion the gate did not accept. It names every reason, and the receipts still missing. */
export declare function finalizeRepairPrompt(missing: string[], reasons: string[]): string;
/**
 * The lock that keeps one loop on a pane. It is named by the tmux server and the pane, so a second run on the same pane
 * (another run id, or the same run started twice) finds it taken.
 */
export declare function paneLockPath(omcRoot: string, state: OperateState): string;
/**
 * Runs the loop until a terminal status, a status that waits for the owner, or the end of the observation window.
 * Persists the state after every step. Resuming a state that has its start prompt sent does not send it again.
 * A pane another loop drives is not touched: the returned state says so. The refusal is stored for this run, so a run
 * that was left as running without a loop pid (a new `start`) reads as blocked; a stored state that a live loop of its own
 * drives is not overwritten.
 */
export declare function runOperate(initial: OperateState, options: RunOperateOptions): Promise<OperateState>;
