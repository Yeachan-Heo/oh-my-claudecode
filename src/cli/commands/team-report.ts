/**
 * `omc team-report`: periodic team activity reports from GitHub (and, with a
 * channel id, Discord). Registered only when OMC_TEAM_REPORT=1.
 *
 *   omc team-report generate --period day|week|month [--org X] [--repo o/r] [--json]
 *   omc team-report list
 *   omc team-report show <id>
 *   omc team-report status
 */

import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getFileDiscordBotToken, getNotificationConfig } from '../../notifications/config.js';
import { redactTokens } from '../../notifications/redact.js';
import type { IntakeRunner } from './intake.js';
import { generateTeamReport } from '../../team-report/generate.js';
import { REPORT_PERIODS, type ReportPeriod } from '../../team-report/collect-github.js';
import { currentMissionBoard, type MissionBoardSection } from '../../team-report/mission-board.js';
import { scheduleTeamReport } from '../../team-report/schedule.js';
import { renderTeamReport } from '../../team-report/template.js';
import { TeamReportStore } from '../../team-report/store.js';

/** Host seams: tests point the store at a temp file and inject the gh runner, the Discord fetch, the token and the clock. */
export interface TeamReportDeps {
  storePath: () => string;
  runner?: IntakeRunner;
  fetchImpl?: typeof fetch;
  discordToken: () => string | undefined;
  missionBoard: () => MissionBoardSection;
  now: () => Date;
}

export function defaultStorePath(): string {
  return join(homedir(), '.omc', 'team-reports', 'reports.sqlite');
}

/**
 * The bot token: the discord-bot notification profile, or else OMC_DISCORD_NOTIFIER_BOT_TOKEN alone. The profile needs a channel as
 * well as a token, and --discord-channel supplies the channel, so a token-only environment must still work here.
 */
export function defaultDiscordToken(): string | undefined {
  return getNotificationConfig()?.['discord-bot']?.botToken || process.env.OMC_DISCORD_NOTIFIER_BOT_TOKEN || undefined;
}

const defaultDeps: TeamReportDeps = {
  storePath: defaultStorePath,
  discordToken: defaultDiscordToken,
  missionBoard: () => currentMissionBoard(process.cwd()),
  now: () => new Date(),
};

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parsePeriod(value: string): ReportPeriod {
  if ((REPORT_PERIODS as readonly string[]).includes(value)) return value as ReportPeriod;
  throw new Error(`unknown period "${value}": use ${REPORT_PERIODS.join(', ')}`);
}

function parseId(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`report id must be a number: ${value}`);
  return Number(value);
}

/** Runs one store action, reports a failure as exit code 1 and always closes the store. */
async function withStore(deps: TeamReportDeps, action: (store: TeamReportStore) => void | Promise<void>): Promise<void> {
  let store: TeamReportStore | undefined;
  try {
    store = TeamReportStore.open(deps.storePath());
    await action(store);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

export function teamReportCommand(overrides: Partial<TeamReportDeps> = {}): Command {
  const deps: TeamReportDeps = { ...defaultDeps, ...overrides };
  const cmd = new Command('team-report');
  cmd.description('Periodic team activity reports from GitHub, stored locally and rendered without a model');

  cmd
    .command('generate')
    .description('Collect activity for the window ending now and store the report')
    .requiredOption('--period <period>', 'day, week or month (rolling window ending now)')
    .option('--org <org>', 'GitHub organisation whose repositories are counted (repeatable)', collect, [] as string[])
    .option('--repo <owner/name>', 'one repository to count (repeatable)', collect, [] as string[])
    .option('--discord-channel <id>', 'also count messages in this Discord channel (bot token from the discord-bot profile)')
    .option('--include-text', 'keep Discord message text in the stored report (needs --discord-channel)')
    .option('--json', 'print the stored data as JSON instead of Markdown')
    .action(async (options: { period: string; org: string[]; repo: string[]; discordChannel?: string; includeText?: boolean; json?: boolean }) => {
      await withStore(deps, async (store) => {
        if (options.includeText && !options.discordChannel) throw new Error('--include-text needs --discord-channel');
        const { id, data } = await generateTeamReport(
          {
            period: parsePeriod(options.period),
            orgs: options.org,
            repos: options.repo,
            discordChannel: options.discordChannel,
            includeText: options.includeText === true,
            now: deps.now(),
          },
          store,
          { runner: deps.runner, fetchImpl: deps.fetchImpl, discordToken: deps.discordToken, missionBoard: deps.missionBoard },
        );
        if (options.json) console.log(JSON.stringify({ id, ...data }, null, 2));
        else process.stdout.write(renderTeamReport(id, data));
      });
    });

  cmd
    .command('list')
    .description('List stored reports, newest first')
    .action(async () => {
      await withStore(deps, (store) => {
        const rows = store.list();
        console.log(rows.length === 0
          ? 'no team reports stored'
          : rows.map((row) => `${row.id}\t${row.period}\t${row.start}\t${row.end}\t${row.generatedAt}\t${row.hasSummary ? 'summary' : '-'}`).join('\n'));
      });
    });

  cmd
    .command('show <id>')
    .description('Print a stored report: its summary when one was saved, then the counts')
    .action(async (idText: string) => {
      await withStore(deps, (store) => {
        const stored = store.get(parseId(idText));
        if (!stored) throw new Error(`no team report with id ${idText}`);
        process.stdout.write(renderTeamReport(stored.id, stored.data, stored.summary));
      });
    });

  cmd
    .command('schedule')
    .description('Register a periodic report with omc cron: writes .omc/cron-scripts/team-report-<period>.sh and installs its schedule')
    .requiredOption('--period <period>', 'day, week or month')
    .option('--cron <expr>', 'five-field cron expression (default: 08:00 daily, Monday 08:00, 1st of the month 08:00)')
    .option('--org <org>', 'GitHub organisation to count (repeatable)', collect, [] as string[])
    .option('--repo <owner/name>', 'one repository to count (repeatable)', collect, [] as string[])
    .option('--discord-channel <id>', 'also count this Discord channel (the bot token must be in the notifications section of .omc-config.json)')
    .action((options: { period: string; cron?: string; org: string[]; repo: string[]; discordChannel?: string }) => {
      try {
        const result = scheduleTeamReport({
          cwd: process.cwd(),
          period: parsePeriod(options.period),
          cron: options.cron,
          orgs: options.org,
          repos: options.repo,
          discordChannel: options.discordChannel,
          discordTokenInConfig: getFileDiscordBotToken() !== undefined,
        });
        if (result.exitCode === 0) console.log(result.message);
        else console.error(result.message);
        process.exitCode = result.exitCode;
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      }
    });

  cmd
    .command('summarize <id>')
    .description('Save a model-written summary for a stored report; show prints it above the counts')
    .requiredOption('--text-file <file>', 'file with the summary in Markdown')
    .action(async (idText: string, options: { textFile: string }) => {
      await withStore(deps, (store) => {
        const id = parseId(idText);
        const text = readFileSync(options.textFile, 'utf8').trim();
        if (text === '') throw new Error('summary file is empty');
        if (!store.setSummary(id, redactTokens(text))) throw new Error(`no team report with id ${idText}`);
        console.log(`summary saved for report ${id}`);
      });
    });

  cmd
    .command('status')
    .description('Show where reports are stored and how many exist')
    .action(async () => {
      await withStore(deps, (store) => {
        const rows = store.list();
        console.log(`store: ${store.path}`);
        console.log(`reports: ${rows.length}`);
        console.log(`latest: ${rows[0]?.generatedAt ?? 'none'}`);
      });
    });

  return cmd;
}
