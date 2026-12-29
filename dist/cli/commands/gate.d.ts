/**
 * `omc gate check` (graph gate nodes). One pass over the open gates of every run:
 * a satisfied gate gets a decision file, which the running graph observes on its
 * next poll, so a suspended run resumes after a rerun. A failed or expired gate is
 * reported, not decided: the run takes its gate_failed edge when it observes the gate.
 * Also updates the gate state of the gated tasks of a task list file. No model takes
 * part, so the command runs from `omc cron`. Registered only with OMC_GRAPH_WAITS=1.
 */
import { Command } from "commander";
import { type GhRunner } from "../../factory/map-ingest.js";
export interface GateCheckOptions {
    readonly runsRoot: string;
    /** Clock in epoch milliseconds (default Date.now). */
    readonly now?: number;
    readonly ghRunner?: GhRunner;
    /** Task list file (`<logdir>/lists/<session>/<agent>.json`) whose gated tasks get their state written back. */
    readonly tasksFile?: string;
}
/** A graph gate of a run: the run and the activation of the gate node. */
export interface GateRef {
    readonly run_id: string;
    readonly activation_id: string;
}
export interface GateCheckResult {
    readonly satisfied: GateRef[];
    /** Graph gates whose event ended without it (a run concluded otherwise, a pull request closed unmerged). */
    readonly failed: GateRef[];
    /** Graph gates whose deadline passed before the event. */
    readonly expired: GateRef[];
    /** Graph gates still open (their event has not happened). */
    readonly still_open: number;
    /** Open graph gates whose check was inconclusive, with the reason (gh unavailable, gh call failed, unreadable output). */
    readonly diagnoses: (GateRef & {
        readonly diagnosis: string;
    })[];
    readonly tasks?: {
        file: string;
        satisfied: number;
        open: number;
    };
}
/** Checks every open graph gate once and writes a decision for each satisfied one. */
export declare function runGateCheck(options: GateCheckOptions): GateCheckResult;
/** The text of a check: a summary line, then a line for each gate that is not open, each diagnosis, and the task file. */
export declare function renderGateCheck(result: GateCheckResult): string;
export declare function gateCommand(): Command;
