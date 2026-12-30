/**
 * `omc tracker`: triage of a draft issue against the repository's issues, read with gh. Off unless OMC_TRACKER=1.
 *
 *   omc tracker dupcheck --title <text> --body-file <file> [--frames <file>] [--component <name>] [--path <path>] [--repo <owner/name>] [--json]
 *   omc tracker calibrate                 fit the duplicate verdict to issues labelled duplicate (.omc/tracker/fit.json)
 *   omc tracker bisect --good <ref> --bad <ref> [--frames <file>] [--component <name>] [--json]
 *
 * Exit codes: 0 answered; 1 gh or git failed (a degraded result is printed where there is one); 2 switch off or
 * unreadable input; 3 gh is not installed or not on PATH.
 */
import { Command } from 'commander';
import { type GhRunner } from '../../lib/tracker/gh.js';
export declare const TRACKER_SWITCH = "OMC_TRACKER";
export interface CliResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}
export interface TrackerDeps {
    cwd: string;
    env: NodeJS.ProcessEnv;
    run: GhRunner;
}
export interface BisectCliOptions {
    good: string;
    bad: string;
    frames?: string;
    component?: string;
    json?: boolean;
}
export interface DupcheckCliOptions {
    title: string;
    bodyFile: string;
    frames?: string;
    component?: string;
    path?: string;
    repo?: string;
    json?: boolean;
}
/** The switch is read from the environment passed in, so tests can set it without touching process.env. */
export declare function trackerSwitchOn(env: NodeJS.ProcessEnv): boolean;
export declare function runDupcheckCommand(options: DupcheckCliOptions, deps: TrackerDeps): Promise<CliResult>;
export declare function runCalibrateCommand(deps: TrackerDeps): Promise<CliResult>;
export declare function runBisectCommand(options: BisectCliOptions, deps: Omit<TrackerDeps, 'run'>): Promise<CliResult>;
export declare function trackerCommand(): Command;
