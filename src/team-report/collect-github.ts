/**
 * GitHub activity for a team report. Reads only through `gh` (the same
 * IntakeRunner that `omc intake` uses), so tests inject a fake runner and no
 * network call happens here. Commits, pull requests and issues are paged at
 * 100 items; every item is checked against the report window again on this
 * side, because the endpoints filter by different fields.
 */

import type { IntakeRunner } from '../cli/commands/intake.js';
import { defaultIntakeRunner } from '../cli/commands/intake.js';

export const REPORT_PERIODS = ['day', 'week', 'month'] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

const PERIOD_MS: Record<ReportPeriod, number> = {
  day: 24 * 3600_000,
  week: 7 * 24 * 3600_000,
  month: 30 * 24 * 3600_000,
};

/** A rolling window that ends at the generation time. */
export interface ReportWindow {
  period: ReportPeriod;
  /** ISO 8601 UTC */
  start: string;
  /** ISO 8601 UTC */
  end: string;
}

export function reportWindow(period: ReportPeriod, now: Date): ReportWindow {
  const end = now.getTime();
  return { period, start: new Date(end - PERIOD_MS[period]).toISOString(), end: new Date(end).toISOString() };
}

export function inWindow(at: string, window: ReportWindow): boolean {
  const time = Date.parse(at);
  return Number.isFinite(time) && time >= Date.parse(window.start) && time <= Date.parse(window.end);
}

export interface GithubEvent {
  source: 'github';
  kind: 'commit' | 'pr' | 'issue';
  /** owner/name */
  repo: string;
  /** GitHub login, or the commit author name when the commit has no linked login */
  person: string;
  /** ISO 8601 */
  at: string;
}

export interface GithubScope {
  orgs: string[];
  repos: string[];
}

export interface GithubCollection {
  events: GithubEvent[];
  warnings: string[];
}

const ORG_REPO_LIMIT = 200;
const PAGE_SIZE = 100;

/**
 * Splits `gh api --paginate` output. Each page is printed as its own JSON
 * value, so the stream is a sequence of arrays (or objects). Brackets inside
 * strings are skipped, so a commit message such as `fix ][` does not split a page.
 */
export function parseJsonPages(text: string): unknown[] {
  const items: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '[' || ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        const value = JSON.parse(text.slice(start, i + 1)) as unknown;
        if (Array.isArray(value)) items.push(...value);
        else items.push(value);
        start = -1;
      }
    }
  }
  return items;
}

function gh(runner: IntakeRunner, args: string[]): string {
  const result = runner('gh', args, { cwd: process.cwd() });
  if (result.status !== 0) {
    const detail = result.stderr.trim().split('\n')[0]?.slice(0, 300) ?? '';
    throw new Error(`gh ${args[0]} failed (${detail || `exit ${result.status}`}) for: gh ${args.join(' ')}`);
  }
  return result.stdout;
}

function ghApi(runner: IntakeRunner, endpoint: string): unknown[] {
  return parseJsonPages(gh(runner, ['api', '--paginate', endpoint]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function loginOf(value: unknown): string | undefined {
  return isRecord(value) && typeof value.login === 'string' ? value.login : undefined;
}

function listRepos(runner: IntakeRunner, org: string, warnings: string[]): string[] {
  const raw = gh(runner, ['repo', 'list', org, '--json', 'name', '--limit', String(ORG_REPO_LIMIT)]);
  const names = (JSON.parse(raw) as Array<{ name: string }>).map((repo) => `${org}/${repo.name}`);
  if (names.length >= ORG_REPO_LIMIT) {
    warnings.push(`org ${org} has ${ORG_REPO_LIMIT} or more repositories; only the first ${ORG_REPO_LIMIT} were counted`);
  }
  return names;
}

function collectRepo(runner: IntakeRunner, repo: string, window: ReportWindow): GithubEvent[] {
  const events: GithubEvent[] = [];

  for (const item of ghApi(runner, `repos/${repo}/commits?since=${window.start}&until=${window.end}&per_page=${PAGE_SIZE}`)) {
    if (!isRecord(item) || !isRecord(item.commit) || !isRecord(item.commit.author)) continue;
    const at = String(item.commit.author.date ?? '');
    if (!inWindow(at, window)) continue;
    const person = loginOf(item.author) ?? String(item.commit.author.name ?? 'unknown');
    events.push({ source: 'github', kind: 'commit', repo, person, at });
  }

  // The pulls endpoint has no `since` filter, so pulls are ordered by update time and filtered here.
  for (const item of ghApi(runner, `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${PAGE_SIZE}`)) {
    if (!isRecord(item)) continue;
    const at = String(item.updated_at ?? '');
    if (!inWindow(at, window)) continue;
    events.push({ source: 'github', kind: 'pr', repo, person: loginOf(item.user) ?? 'unknown', at });
  }

  for (const item of ghApi(runner, `repos/${repo}/issues?state=all&since=${window.start}&per_page=${PAGE_SIZE}`)) {
    if (!isRecord(item) || item.pull_request !== undefined) continue;
    const at = String(item.updated_at ?? '');
    if (!inWindow(at, window)) continue;
    events.push({ source: 'github', kind: 'issue', repo, person: loginOf(item.user) ?? 'unknown', at });
  }

  return events;
}

/** Collects activity for the scope's organisations and repositories. Any failing `gh` call fails the whole collection. */
export function collectGithub(scope: GithubScope, window: ReportWindow, runner: IntakeRunner = defaultIntakeRunner): GithubCollection {
  const warnings: string[] = [];
  const repos = new Set(scope.repos);
  for (const org of scope.orgs) {
    for (const repo of listRepos(runner, org, warnings)) repos.add(repo);
  }
  const events: GithubEvent[] = [];
  for (const repo of repos) {
    events.push(...collectRepo(runner, repo, window));
  }
  return { events, warnings };
}
