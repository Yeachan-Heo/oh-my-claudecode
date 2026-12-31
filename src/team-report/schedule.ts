/**
 * Schedules a team report through `omc cron`: writes the job script
 * into .omc/cron-scripts and registers it with the host scheduler. Output is
 * saved locally (deliver local) because no notification platform is implied.
 */

import { lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addCronJob, type CronEnv, type CronResult, defaultCronEnv, listCronJobs } from '../cli/commands/cron.js';
import { getFileDiscordBotToken } from '../notifications/config.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import type { ReportPeriod } from './collect-github.js';
import { validateScope } from './generate.js';

/** Default schedules: 08:00 every day, Monday 08:00, and the 1st of the month at 08:00. */
const DEFAULT_CRON: Record<ReportPeriod, string> = {
  day: '0 8 * * *',
  week: '0 8 * * 1',
  month: '0 8 1 * *',
};

/** A report needs the GitHub API and the Discord read; ten minutes is generous for both. */
const SCHEDULE_TIMEOUT_SEC = 600;

export interface ScheduleOptions {
  cwd: string;
  period: ReportPeriod;
  cron?: string;
  orgs: string[];
  repos: string[];
  discordChannel?: string;
}

export function jobNameFor(period: ReportPeriod): string {
  return `team-report-${period}`;
}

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

/** A single-quoted word in the script cannot hold a quote or a line break. */
const UNQUOTABLE = /['\r\n]/;

/**
 * The script holds only validated values: names and digits from the options, and the runtime paths, which are single-quoted
 * and checked here. It runs the same node and CLI that registered the job, so cron finds them without its own PATH.
 */
export function teamReportScript(options: Omit<ScheduleOptions, 'cwd' | 'cron'>, runtime: ScriptRuntime): string {
  const args = [`--period ${options.period}`];
  for (const org of options.orgs) args.push(`--org ${org}`);
  for (const repo of options.repos) args.push(`--repo ${repo}`);
  if (options.discordChannel !== undefined) args.push(`--discord-channel ${options.discordChannel}`);
  return [
    '#!/usr/bin/env bash',
    '# Written by omc team-report schedule. Run schedule again to change it.',
    'set -euo pipefail',
    ...(runtime.path ? [`export PATH='${runtime.path}'`] : []),
    ...(runtime.configDir ? [`export CLAUDE_CONFIG_DIR='${runtime.configDir}'`] : []),
    'export OMC_TEAM_REPORT=1',
    `'${runtime.execPath}' '${runtime.cliPath}' team-report generate ${args.join(' ')}`,
    '',
  ].join('\n');
}

/** Whether `path` is a symbolic link. A path that does not exist is not one. */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function unquotable(label: string, value: string): string | undefined {
  return UNQUOTABLE.test(value) ? `${label} contains characters that cannot be written into a scheduler entry: ${value}` : undefined;
}

export function scheduleTeamReport(options: ScheduleOptions, overrides: Partial<CronEnv> = {}): CronResult {
  const problem = validateScope(options.orgs, options.repos, options.discordChannel);
  if (problem) return { exitCode: 1, message: problem };
  if (options.discordChannel !== undefined && getFileDiscordBotToken() === undefined) {
    return {
      exitCode: 1,
      message: 'no Discord bot token reaches a scheduled job: it starts with an empty environment, and the token in OMC_DISCORD_NOTIFIER_BOT_TOKEN never gets there, so every run would fail. Put the token in the discord-bot entry of the notifications section of .omc-config.json, and give that section a boolean enabled, or schedule without --discord-channel.',
    };
  }

  const name = jobNameFor(options.period);
  if (listCronJobs(options.cwd).some((job) => job.name === name)) {
    return { exitCode: 1, message: `${name} is already scheduled; remove it first with OMC_CRON=1 omc cron remove ${name}` };
  }

  const env = { ...defaultCronEnv(), ...overrides };
  if (env.platform === 'win32' && options.period !== 'day') {
    return {
      exitCode: 1,
      message: `${options.period} reports cannot be scheduled on Windows: the Windows entry takes only daily reports, because the week and month cron forms are not translated to schtasks. Use --period day, or schedule on Linux or macOS.`,
    };
  }
  if (!env.cliPath) return { exitCode: 1, message: 'cannot determine the omc CLI path for the scheduler entry' };
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim() || process.env.OMC_CLAUDE_CONFIG_DIR?.trim();
  const runtime: ScriptRuntime = {
    execPath: env.execPath,
    cliPath: env.cliPath,
    path: env.platform === 'win32' ? undefined : process.env.PATH,
    configDir: configured ? getClaudeConfigDir() : undefined,
  };
  const checked: Array<[string, string]> = [['node path', runtime.execPath], ['omc CLI path', runtime.cliPath]];
  if (runtime.path) checked.push(['PATH', runtime.path]);
  if (runtime.configDir) checked.push(['CLAUDE_CONFIG_DIR', runtime.configDir]);
  for (const [label, value] of checked) {
    const refused = unquotable(label, value);
    if (refused) return { exitCode: 1, message: refused };
  }

  const script = `.omc/cron-scripts/${name}.sh`;
  const absolute = join(options.cwd, script);
  // mkdir and a plain write follow a link out of the project: refuse before anything is written.
  for (const part of ['.omc', join('.omc', 'cron-scripts'), script]) {
    if (isSymlink(join(options.cwd, part))) {
      return {
        exitCode: 1,
        message: `${part} is a symbolic link; the job script is not written through it. Remove the link and schedule again.`,
      };
    }
  }
  mkdirSync(dirname(absolute), { recursive: true });
  // Stage the script beside its target and rename it over the target: rename replaces the entry, not what a link points to.
  const staged = `${absolute}.${process.pid}.tmp`;
  writeFileSync(staged, teamReportScript(options, runtime), { flag: 'wx' });
  renameSync(staged, absolute);

  return addCronJob(
    {
      cwd: options.cwd,
      name,
      cron: (options.cron ?? DEFAULT_CRON[options.period]).trim(),
      script,
      deliver: 'local',
      timeoutSec: SCHEDULE_TIMEOUT_SEC,
    },
    overrides,
  );
}
