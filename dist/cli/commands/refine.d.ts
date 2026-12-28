/**
 * `omc refine` - the refinement controller. Each subcommand reads or writes one run under .omc/refine/<run-id>/.
 *
 * init     freezes the rubric and copies the original; no model call
 * judge    reserves a judge pair, then asks the two pinned providers for a blind score (read-only)
 * record   scores a stored assessment, decides acceptance and stops the run when a rule fires
 * correct  replaces the frozen rubric with a new version; the original and the kept best must be scored again
 * status   reads the run's limits and state; no model call
 * stop     stops the run at once
 * report   writes report.md and trajectory.json
 * borda-open  draws and writes the presentation order of the next Borda round, before the panel judges
 * borda     records the panel's rankings for an open Borda round, by its number
 *
 * Exit codes: 0 ok, 1 refused or failed, 4 a rubric change without a correction.
 */
import type { Command } from 'commander';
import { type RunStatus } from '../../refine/ledger.js';
export declare function renderRefineStatus(status: RunStatus, options: {
    json: boolean;
}): string;
export declare function refineCommand(program: Command): Command;
