/**
 * Schedules a team report through `omc cron`: writes the job script
 * into .omc/cron-scripts and registers it with the host scheduler. Output is
 * saved locally (deliver local) because no notification platform is implied.
 */
import { type CronEnv, type CronResult } from '../cli/commands/cron.js';
import type { ReportPeriod } from './collect-github.js';
export interface ScheduleOptions {
    cwd: string;
    period: ReportPeriod;
    cron?: string;
    orgs: string[];
    repos: string[];
    discordChannel?: string;
}
export declare function jobNameFor(period: ReportPeriod): string;
/**
 * The node, CLI and PATH of the scheduling shell, which the job script runs with. The job starts with a bare environment. `path`
 * is unset on win32: a Windows PATH is not a bash PATH, and a scheduled task keeps the user's PATH anyway.
 */
export interface ScriptRuntime {
    execPath: string;
    cliPath: string;
    path?: string;
    /** The resolved config dir when CLAUDE_CONFIG_DIR or OMC_CLAUDE_CONFIG_DIR is set for the scheduling process: the job reads its config from the same place. */
    configDir?: string;
}
/**
 * The script holds only validated values: names and digits from the options, and the runtime paths, which are single-quoted
 * and checked here. It runs the same node and CLI that registered the job, so cron finds them without its own PATH.
 */
export declare function teamReportScript(options: Omit<ScheduleOptions, 'cwd' | 'cron'>, runtime: ScriptRuntime): string;
export declare function scheduleTeamReport(options: ScheduleOptions, overrides?: Partial<CronEnv>): CronResult;
