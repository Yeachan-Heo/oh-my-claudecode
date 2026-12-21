/**
 * One report run: collect every source, then store. Nothing is stored unless
 * every source succeeded, so a failing run leaves the previous report intact.
 */

import type { IntakeRunner } from '../cli/commands/intake.js';
import { buildReport, type DiscordInput, type TeamReportData } from './aggregate.js';
import { collectDiscord } from './collect-discord.js';
import { collectGithub, reportWindow, type ReportPeriod } from './collect-github.js';
import type { MissionBoardSection } from './mission-board.js';
import type { TeamReportStore } from './store.js';

const ORG_PATTERN = /^[A-Za-z0-9_.-]+$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const CHANNEL_PATTERN = /^\d{5,25}$/;

export interface GenerateOptions {
  period: ReportPeriod;
  orgs: string[];
  repos: string[];
  /** Discord channel snowflake; omitted when the report has no Discord part */
  discordChannel?: string;
  includeText?: boolean;
  now: Date;
}

/** Host seams: the gh runner, the Discord fetch, and the bot token from the notification profile. */
export interface GenerateDeps {
  runner?: IntakeRunner;
  fetchImpl?: typeof fetch;
  discordToken?: () => string | undefined;
  missionBoard?: () => MissionBoardSection;
}

export interface GenerateResult {
  id: number;
  data: TeamReportData;
}

export function validateScope(orgs: string[], repos: string[], discordChannel?: string): string | undefined {
  if (orgs.length === 0 && repos.length === 0) return 'give at least one --org or --repo';
  const badOrg = orgs.find((org) => !ORG_PATTERN.test(org));
  if (badOrg) return `invalid organisation name "${badOrg}"`;
  const badRepo = repos.find((repo) => !REPO_PATTERN.test(repo));
  if (badRepo) return `invalid repository "${badRepo}": use owner/name`;
  if (discordChannel !== undefined && !CHANNEL_PATTERN.test(discordChannel)) {
    return `invalid Discord channel id "${discordChannel}": use the numeric id`;
  }
  return undefined;
}

export async function generateTeamReport(options: GenerateOptions, store: TeamReportStore, deps: GenerateDeps = {}): Promise<GenerateResult> {
  const problem = validateScope(options.orgs, options.repos, options.discordChannel);
  if (problem) throw new Error(problem);

  const window = reportWindow(options.period, options.now);
  const github = collectGithub({ orgs: options.orgs, repos: options.repos }, window, deps.runner);

  let discord: DiscordInput | undefined;
  if (options.discordChannel !== undefined) {
    const token = deps.discordToken?.();
    if (!token) {
      throw new Error('no discord-bot token in the notification profile (set the discord-bot profile or OMC_DISCORD_NOTIFIER_BOT_TOKEN)');
    }
    const includeText = options.includeText === true;
    const messages = await collectDiscord({
      channelId: options.discordChannel,
      token,
      window,
      includeText,
      fetchImpl: deps.fetchImpl,
    });
    discord = { channelId: options.discordChannel, includeText, messages };
  }

  const data = buildReport({
    window,
    generatedAt: options.now.toISOString(),
    github: github.events,
    ...(discord ? { discord } : {}),
    ...(deps.missionBoard ? { missionBoard: deps.missionBoard() } : {}),
    warnings: github.warnings,
  });
  const id = store.insert(data);
  return { id, data };
}
