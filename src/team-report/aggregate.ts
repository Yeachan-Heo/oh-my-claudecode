/**
 * Counts per person and per repository. Pure functions: the collectors hand in
 * events, the store keeps the result as JSON, and the template only renders it.
 */

import type { GithubEvent, ReportWindow } from './collect-github.js';
import type { DiscordMessage } from './collect-discord.js';
import type { MissionBoardSection } from './mission-board.js';

export interface PersonRow {
  person: string;
  commits: number;
  prs: number;
  issues: number;
  messages: number;
  /** Earliest and latest activity in the window, ISO 8601 */
  firstAt: string;
  lastAt: string;
}

export interface RepoRow {
  repo: string;
  commits: number;
  prs: number;
  issues: number;
}

export interface DiscordSection {
  channelId: string;
  messages: number;
  /** Message text, only when the report was generated with include-text */
  texts?: Array<{ person: string; at: string; content: string }>;
}

export interface TeamReportData {
  period: ReportWindow['period'];
  start: string;
  end: string;
  generatedAt: string;
  totals: { commits: number; prs: number; issues: number; messages: number };
  people: PersonRow[];
  repos: RepoRow[];
  discord?: DiscordSection;
  missionBoard?: MissionBoardSection;
  warnings: string[];
}

export interface DiscordInput {
  channelId: string;
  includeText: boolean;
  messages: DiscordMessage[];
}

export interface BuildReportInput {
  window: ReportWindow;
  generatedAt: string;
  github: GithubEvent[];
  discord?: DiscordInput;
  missionBoard?: MissionBoardSection;
  warnings: string[];
}

interface Counts {
  commits: number;
  prs: number;
  issues: number;
}

function totalOf(row: Counts & { messages?: number }): number {
  return row.commits + row.prs + row.issues + (row.messages ?? 0);
}

export function buildReport(input: BuildReportInput): TeamReportData {
  const people = new Map<string, PersonRow>();
  const repos = new Map<string, RepoRow>();
  const totals = { commits: 0, prs: 0, issues: 0, messages: 0 };

  const personFor = (name: string, at: string): PersonRow => {
    let row = people.get(name);
    if (!row) {
      row = { person: name, commits: 0, prs: 0, issues: 0, messages: 0, firstAt: at, lastAt: at };
      people.set(name, row);
    }
    const time = Date.parse(at);
    if (time < Date.parse(row.firstAt)) row.firstAt = at;
    if (time > Date.parse(row.lastAt)) row.lastAt = at;
    return row;
  };

  for (const event of input.github) {
    const person = personFor(event.person, event.at);
    let repo = repos.get(event.repo);
    if (!repo) {
      repo = { repo: event.repo, commits: 0, prs: 0, issues: 0 };
      repos.set(event.repo, repo);
    }
    if (event.kind === 'commit') {
      person.commits++;
      repo.commits++;
      totals.commits++;
    } else if (event.kind === 'pr') {
      person.prs++;
      repo.prs++;
      totals.prs++;
    } else {
      person.issues++;
      repo.issues++;
      totals.issues++;
    }
  }

  let discord: DiscordSection | undefined;
  if (input.discord) {
    const { channelId, includeText, messages } = input.discord;
    for (const message of messages) {
      personFor(message.person, message.at).messages++;
    }
    totals.messages = messages.length;
    discord = {
      channelId,
      messages: messages.length,
      ...(includeText
        ? { texts: messages.map((m) => ({ person: m.person, at: m.at, content: m.content ?? '' })) }
        : {}),
    };
  }

  const sortedPeople = [...people.values()]
    .sort((a, b) => totalOf(b) - totalOf(a) || a.person.localeCompare(b.person))
    .map((row) => ({
      ...row,
      firstAt: new Date(Date.parse(row.firstAt)).toISOString(),
      lastAt: new Date(Date.parse(row.lastAt)).toISOString(),
    }));
  const sortedRepos = [...repos.values()].sort((a, b) => totalOf(b) - totalOf(a) || a.repo.localeCompare(b.repo));

  return {
    period: input.window.period,
    start: input.window.start,
    end: input.window.end,
    generatedAt: input.generatedAt,
    totals,
    people: sortedPeople,
    repos: sortedRepos,
    ...(discord ? { discord } : {}),
    ...(input.missionBoard ? { missionBoard: input.missionBoard } : {}),
    warnings: [...input.warnings],
  };
}
