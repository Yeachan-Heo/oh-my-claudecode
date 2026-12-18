/**
 * Schedules a team report through `omc cron` (E12-01): writes the job script
 * into .omc/cron-scripts and registers it with the host scheduler. Output is
 * saved locally (deliver local) because no notification platform is implied.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { addCronJob, type CronEnv, type CronResult, listCronJobs } from '../cli/commands/cron.js';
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

/** The script holds only validated values (names, digits), so nothing needs shell quoting. */
export function teamReportScript(options: Omit<ScheduleOptions, 'cwd' | 'cron'>): string {
  const args = [`--period ${options.period}`];
  for (const org of options.orgs) args.push(`--org ${org}`);
  for (const repo of options.repos) args.push(`--repo ${repo}`);
  if (options.discordChannel !== undefined) args.push(`--discord-channel ${options.discordChannel}`);
  return [
    '#!/usr/bin/env bash',
    '# Written by omc team-report schedule. Run schedule again to change it.',
    'set -euo pipefail',
    'export OMC_TEAM_REPORT=1',
    `omc team-report generate ${args.join(' ')}`,
    '',
  ].join('\n');
}

export function scheduleTeamReport(options: ScheduleOptions, overrides: Partial<CronEnv> = {}): CronResult {
  const problem = validateScope(options.orgs, options.repos, options.discordChannel);
  if (problem) return { exitCode: 1, message: problem };

  const name = jobNameFor(options.period);
  if (listCronJobs(options.cwd).some((job) => job.name === name)) {
    return { exitCode: 1, message: `${name} is already scheduled; remove it first with omc cron remove ${name}` };
  }

  const script = `.omc/cron-scripts/${name}.sh`;
  const absolute = join(options.cwd, script);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, teamReportScript(options));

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
