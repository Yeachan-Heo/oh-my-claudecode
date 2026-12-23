/**
 * GitHub activity for a team report. Reads only through `gh` (the same
 * IntakeRunner that `omc intake` uses), so tests inject a fake runner and no
 * network call happens here. Commits, pull requests and issues are read at
 * 100 items a page; every item is checked against the report window again on
 * this side, because the endpoints filter by different fields. A pull request
 * or issue counts by the time it was opened, and a commit by its commit date,
 * the field the commits endpoint filters on. Bot accounts are not counted. Commits come from the default branch only (the commits
 * endpoint without a sha), so work on another branch counts once it is merged into the default branch.
 */

import type { IntakeRunner } from '../cli/commands/intake.js';
import { defaultIntakeRunner } from '../cli/commands/intake.js';

export const REPORT_PERIODS = ['day', 'week', 'month'] as const;
export type ReportPeriod = (typeof REPORT_PERIODS)[number];

const PERIOD_MS: Record<Exclude<ReportPeriod, 'month'>, number> = {
  day: 24 * 3600_000,
  week: 7 * 24 * 3600_000,
};

/**
 * The start of the calendar month before `end`, in local time: the same day and time, clamped to the last day of a shorter month.
 * A month window is therefore its real length (28 to 31 days), so no day falls between two monthly reports.
 */
export function calendarMonthStart(end: Date): Date {
  const start = new Date(end.getTime());
  const day = end.getDate();
  start.setDate(1);
  start.setMonth(start.getMonth() - 1);
  const lastDay = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  start.setDate(Math.min(day, lastDay));
  return start;
}

/** A window that ends at the generation time: a day or a week has a fixed length, a month is the calendar month before. */
export interface ReportWindow {
  period: ReportPeriod;
  /** ISO 8601 UTC */
  start: string;
  /** ISO 8601 UTC */
  end: string;
}

export function reportWindow(period: ReportPeriod, now: Date): ReportWindow {
  const end = now.getTime();
  const startMs = period === 'month' ? calendarMonthStart(now).getTime() : end - PERIOD_MS[period];
  return { period, start: new Date(startMs).toISOString(), end: new Date(end).toISOString() };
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

/** A failing gh call. `detail` is the first line of its stderr, which names the HTTP status. */
class GhFailure extends Error {
  constructor(readonly detail: string, args: string[]) {
    super(`gh ${args[0]} failed (${detail}) for: gh ${args.join(' ')}`);
  }
}

function gh(runner: IntakeRunner, args: string[]): string {
  const result = runner('gh', args, { cwd: process.cwd() });
  if (result.status !== 0) {
    const detail = result.stderr.trim().split('\n')[0]?.slice(0, 300) ?? '';
    throw new GhFailure(detail || `exit ${result.status}`, args);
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

/** A GitHub user object of a bot account: the login ends in [bot] or the type is Bot. */
function isBot(user: unknown): boolean {
  if (!isRecord(user)) return false;
  const login = typeof user.login === 'string' ? user.login : '';
  return login.endsWith('[bot]') || user.type === 'Bot';
}

function listRepos(runner: IntakeRunner, org: string, warnings: string[]): string[] {
  const raw = gh(runner, ['repo', 'list', org, '--json', 'name', '--limit', String(ORG_REPO_LIMIT)]);
  const names = (JSON.parse(raw) as Array<{ name: string }>).map((repo) => `${org}/${repo.name}`);
  if (names.length >= ORG_REPO_LIMIT) {
    warnings.push(`org ${org} has ${ORG_REPO_LIMIT} or more repositories; only the first ${ORG_REPO_LIMIT} were counted`);
  }
  return names;
}

/**
 * The pull requests updated since the window start, newest update first. The pulls endpoint has no `since` filter, so the
 * pages are read one by one and reading stops at the first page whose oldest item is older than the window start.
 */
function pullsUpdatedSince(runner: IntakeRunner, repo: string, window: ReportWindow): unknown[] {
  const pulls: unknown[] = [];
  const start = Date.parse(window.start);
  for (let page = 1; ; page += 1) {
    const items = parseJsonPages(
      gh(runner, ['api', `repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`]),
    );
    pulls.push(...items);
    const last = items[items.length - 1];
    const oldest = isRecord(last) ? Date.parse(String(last.updated_at ?? '')) : Number.NaN;
    if (items.length < PAGE_SIZE || (Number.isFinite(oldest) && oldest < start)) return pulls;
  }
}

/**
 * Whether a failing endpoint means that the repository has no such data, so an org listing may skip it: an empty repository
 * (409), disabled issues (410), a legal block (451) and an access block (403) that is not a rate limit. A rate limit, an auth
 * failure, a server error, a timeout or an unknown status fails the collection, because the counts would be short.
 */
function isNoDataFailure(detail: string): boolean {
  const status = /HTTP (\d{3})/.exec(detail)?.[1];
  if (status === '409' || status === '410' || status === '451') return true;
  return status === '403' && !/rate limit|abuse/i.test(detail);
}

/**
 * Reads one repository. `lenient` is set for a repository that came from an org listing: an endpoint there that has no data
 * (see isNoDataFailure) is skipped with a warning. Any other failure, and every failure of a repository the user named, fails
 * the collection.
 */
function collectRepo(runner: IntakeRunner, repo: string, window: ReportWindow, lenient: string[] | undefined): GithubEvent[] {
  const events: GithubEvent[] = [];
  const read = (part: string, load: () => unknown[]): unknown[] => {
    try {
      return load();
    } catch (error) {
      if (lenient === undefined || !(error instanceof GhFailure) || !isNoDataFailure(error.detail)) throw error;
      lenient.push(`${repo} ${part} skipped: ${error.detail}`);
      return [];
    }
  };

  for (const item of read('commits', () => ghApi(runner, `repos/${repo}/commits?since=${window.start}&until=${window.end}&per_page=${PAGE_SIZE}`))) {
    if (!isRecord(item) || !isRecord(item.commit) || isBot(item.author)) continue;
    const committer = isRecord(item.commit.committer) ? item.commit.committer : item.commit.author;
    if (!isRecord(committer)) continue;
    const at = String(committer.date ?? '');
    if (!inWindow(at, window)) continue;
    const authorName = isRecord(item.commit.author) ? String(item.commit.author.name ?? 'unknown') : 'unknown';
    const person = loginOf(item.author) ?? authorName;
    events.push({ source: 'github', kind: 'commit', repo, person, at });
  }

  for (const item of read('pull requests', () => pullsUpdatedSince(runner, repo, window))) {
    if (!isRecord(item) || isBot(item.user)) continue;
    const at = String(item.created_at ?? '');
    if (!inWindow(at, window)) continue;
    events.push({ source: 'github', kind: 'pr', repo, person: loginOf(item.user) ?? 'unknown', at });
  }

  for (const item of read('issues', () => ghApi(runner, `repos/${repo}/issues?state=all&since=${window.start}&per_page=${PAGE_SIZE}`))) {
    if (!isRecord(item) || item.pull_request !== undefined || isBot(item.user)) continue;
    const at = String(item.created_at ?? '');
    if (!inWindow(at, window)) continue;
    events.push({ source: 'github', kind: 'issue', repo, person: loginOf(item.user) ?? 'unknown', at });
  }

  return events;
}

/**
 * Collects activity for the scope's organisations and repositories. A repository the user named with --repo fails the
 * collection when a gh call fails. A repository found through an org skips a part that has no data and adds a warning; any
 * other gh failure fails the collection.
 */
export function collectGithub(scope: GithubScope, window: ReportWindow, runner: IntakeRunner = defaultIntakeRunner): GithubCollection {
  const warnings: string[] = [];
  const named = [...new Set(scope.repos)];
  const fromOrgs: string[] = [];
  for (const org of scope.orgs) {
    for (const repo of listRepos(runner, org, warnings)) {
      if (!named.includes(repo) && !fromOrgs.includes(repo)) fromOrgs.push(repo);
    }
  }
  const events: GithubEvent[] = [];
  for (const repo of named) events.push(...collectRepo(runner, repo, window, undefined));
  for (const repo of fromOrgs) events.push(...collectRepo(runner, repo, window, warnings));
  return { events, warnings };
}
