/**
 * Scripted cron jobs (`omc cron`).
 *
 *   omc cron add --name <name> --cron <expr> --script .omc/cron-scripts/<file>
 *       [--prompt-file .omc/cron-scripts/<file.md> --until <iso> --max-usd <n> --max-total-usd <n>
 *        [--tools Read,Grep,Glob] [--max-turns 5]]
 *   omc cron list [--json]
 *   omc cron remove <name>
 *   omc cron run <name>          (what the crontab entry calls)
 *
 * A job runs a bash or python script from .omc/cron-scripts on a host schedule.
 * The script's stdout goes to the notification channel. Silencing rules are ported from hermes-agent (MIT), file
 * apps/docs/content/en/guides/cron-script-only.md: an empty output is quiet,
 * and a final {"wakeAgent": false} line is quiet.
 *
 * A job with --prompt-file also wakes a read-only model with that prompt and the script's output (cron-wake.ts). No model
 * takes part in a job without it.
 */
import { Command } from 'commander';
import { type CronWake } from './cron-wake.js';
import { type IntakeRunner } from './intake.js';
export declare const CRON_PLATFORMS: readonly ["telegram", "discord", "slack", "webhook"];
export type CronPlatform = (typeof CRON_PLATFORMS)[number];
export type CronDelivery = 'notify' | 'local';
export interface CronJob {
    name: string;
    cron: string;
    /** Script path relative to the project directory, inside .omc/cron-scripts */
    script: string;
    deliver: CronDelivery;
    platforms: CronPlatform[];
    timeoutSec: number;
    /** Present when the job wakes a model (see cron-wake.ts). */
    wake?: CronWake;
}
export interface CronResult {
    exitCode: number;
    message: string;
}
/** Host facts and the scheduler runner. Tests inject a fake runner and paths. */
export interface CronEnv {
    runner: IntakeRunner;
    platform: NodeJS.Platform;
    execPath: string;
    cliPath: string;
}
export interface AddCronOptions {
    cwd: string;
    name: string;
    cron: string;
    script: string;
    deliver?: CronDelivery;
    platforms?: string[];
    timeoutSec?: number;
    /** With promptFile the job wakes a model; the other wake fields are then required (until, maxUsd, maxTotalUsd) or defaulted. */
    promptFile?: string;
    until?: string;
    maxUsd?: number;
    maxTotalUsd?: number;
    tools?: string[];
    maxTurns?: number;
}
export declare function defaultCronEnv(): CronEnv;
/** Register a job: validate, install the crontab entry or scheduled task, then record it. */
export declare function addCronJob(options: AddCronOptions, overrides?: Partial<CronEnv>): CronResult;
export declare function listCronJobs(cwd: string): CronJob[];
/** Unregister a job and drop its crontab entry or scheduled task. Other jobs stay. */
export declare function removeCronJob(options: {
    cwd: string;
    name: string;
}, overrides?: Partial<CronEnv>): CronResult;
/**
 * Run one job as the crontab entry does. A successful, quiet run prints
 * nothing, because cron mails any stdout to the owner. Failures print a line
 * and exit 1.
 */
export declare function runCronJob(options: {
    cwd: string;
    name: string;
}): Promise<CronResult>;
export declare function cronCommand(): Command;
