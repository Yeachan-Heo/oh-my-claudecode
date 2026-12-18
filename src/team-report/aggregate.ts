/**
 * Counts per person and per repository. Pure functions: the collectors hand in
 * events, the store keeps the result as JSON, and the template only renders it.
 */

import type { GithubEvent, ReportWindow } from './collect-github.js';

export interface PersonRow {
  person: string;
  commits: number;
  prs: number;
  issues: number;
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

export interface TeamReportData {
  period: ReportWindow['period'];
  start: string;
  end: string;
  generatedAt: string;
  totals: { commits: number; prs: number; issues: number };
  people: PersonRow[];
  repos: RepoRow[];
  warnings: string[];
}

export interface BuildReportInput {
  window: ReportWindow;
  generatedAt: string;
  github: GithubEvent[];
  warnings: string[];
}

function totalOf(row: { commits: number; prs: number; issues: number }): number {
  return row.commits + row.prs + row.issues;
}

export function buildReport(input: BuildReportInput): TeamReportData {
  const people = new Map<string, PersonRow>();
  const repos = new Map<string, RepoRow>();
  const totals = { commits: 0, prs: 0, issues: 0 };

  for (const event of input.github) {
    const time = Date.parse(event.at);
    let person = people.get(event.person);
    if (!person) {
      person = { person: event.person, commits: 0, prs: 0, issues: 0, firstAt: event.at, lastAt: event.at };
      people.set(event.person, person);
    }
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

    if (time < Date.parse(person.firstAt)) person.firstAt = event.at;
    if (time > Date.parse(person.lastAt)) person.lastAt = event.at;
  }

  const sortedPeople = [...people.values()]
    .sort((a, b) => totalOf(b) - totalOf(a) || a.person.localeCompare(b.person))
    .map((row) => ({ ...row, firstAt: new Date(Date.parse(row.firstAt)).toISOString(), lastAt: new Date(Date.parse(row.lastAt)).toISOString() }));
  const sortedRepos = [...repos.values()].sort((a, b) => totalOf(b) - totalOf(a) || a.repo.localeCompare(b.repo));

  return {
    period: input.window.period,
    start: input.window.start,
    end: input.window.end,
    generatedAt: input.generatedAt,
    totals,
    people: sortedPeople,
    repos: sortedRepos,
    warnings: [...input.warnings],
  };
}
