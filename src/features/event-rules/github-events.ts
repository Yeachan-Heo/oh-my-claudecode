/**
 * Events of one GitHub repository for event rules: merged pull requests, opened issues and CI results per commit.
 * The caller keeps the CI state between reads and saves it; this module does no file I/O and starts nothing.
 * Every call goes through a GhRunner, so tests replace gh without touching PATH.
 */

import { z } from 'zod';
import { createBudgetGate, parseRateLimit } from '../pr-watch/budget.js';
import type { GhRunner } from '../pr-watch/gh.js';
import type { RepoEvent, RuleEvent } from './types.js';

export type ReadMode = 'watch' | 'preview';

/** Lower bounds in milliseconds: `list` for pull requests and issues, `ci` for CI groups. */
export interface EventsSince {
  readonly list: number;
  readonly ci: number;
}

export interface RepoEventsResult {
  readonly events: RepoEvent[];
  /** The kinds whose list reached the page limit while more items may follow. */
  readonly truncated: RuleEvent[];
  /**
   * True only when the rate budget was under its reserve and nothing was read. An empty result with `skipped: false`
   * means the repository really had no new events. The caller must not move its time bounds after a skipped read,
   * or the events of that span are lost.
   */
  readonly skipped: boolean;
}

const PAGE_SIZE = 100;
const WATCH_PAGES = 5;
const PREVIEW_PAGES = 1;
const RUN_WINDOW_MS = 24 * 60 * 60_000;
const BUDGET_RESERVE = 200;
const GRAPHQL_PER_READ = 10;
const PREVIEW_CI_GROUPS = 20;
const PENDING_RECHECK_MS = 5 * 60_000;
const PENDING_LIMIT_MS = 2 * 60 * 60_000;
const CONFIRM_MS = 60_000;
const CI_KINDS: readonly RuleEvent[] = ['ci-passed', 'ci-failed'];
const REPO_NAME = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const STATUS_QUERY = 'query($owner: String!, $name: String!, $oid: GitObjectID!) { repository(owner: $owner, name: $name) { object(oid: $oid) { ... on Commit { statusCheckRollup { state } } } } }';

const userSchema = z.object({ login: z.string() }).nullable();
const labelsSchema = z.array(z.object({ name: z.string() }));

const pullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  updated_at: z.string(),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable(),
  base: z.object({ ref: z.string() }),
  user: userSchema,
  labels: labelsSchema,
});

const issueSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  created_at: z.string(),
  pull_request: z.unknown(),
  user: userSchema,
  labels: labelsSchema,
});

const runSchema = z.object({
  head_sha: z.string(),
  head_branch: z.string().nullable(),
  status: z.string(),
  updated_at: z.string(),
  html_url: z.string(),
  display_title: z.string(),
  actor: userSchema.optional(),
  head_repository: z.object({ full_name: z.string() }).nullable(),
});

const runsPageSchema = z.object({ total_count: z.number().int(), workflow_runs: z.array(runSchema) });

const statusSchema = z.object({
  data: z.object({
    repository: z.object({
      object: z.object({ statusCheckRollup: z.object({ state: z.string() }).nullable() }).nullable(),
    }).nullable(),
  }),
});

type GhRun = z.infer<typeof runSchema>;

/** The CI state of one commit and branch between two reads. */
const ciGroupSchema = z.object({
  /** Largest updated_at of the group's runs, in ms, at the last read. A change of this value clears the rest of the entry. */
  updatedMs: z.number(),
  /** Confirmed result for this updatedMs. For passed and failed the event was already emitted. Absent until confirmed. */
  result: z.enum(['passed', 'failed', 'pending']).optional(),
  /** First answer of a completed group, not yet confirmed by a second answer at least CONFIRM_MS later. No event yet. */
  unconfirmed: z.object({ result: z.enum(['passed', 'failed']), seenMs: z.number() }).optional(),
  /** First PENDING answer for this updatedMs; the watch stops asking two hours after it. */
  pendingSinceMs: z.number().optional(),
  /** Last PENDING answer, in ms. Used only while result is 'pending'. */
  checkedMs: z.number().optional(),
});

export const eventsStateSchema = z.object({ ci: z.record(z.string(), ciGroupSchema) });
export type CiGroupState = z.infer<typeof ciGroupSchema>;
export type EventsState = z.infer<typeof eventsStateSchema>;

/** The state of a repository before its first watch read. */
export function createEventsState(): EventsState {
  return { ci: {} };
}

/** One gh api call, parsed and checked against the schema. A non-zero exit throws with gh's message. */
async function ghJson<T extends z.ZodTypeAny>(gh: GhRunner, args: string[], schema: T): Promise<z.infer<T>> {
  const result = await gh(['api', ...args]);
  if (result.code !== 0) throw new Error(`gh api ${args[0]} failed: ${result.stderr.trim()}`);
  return schema.parse(JSON.parse(result.stdout));
}

/** Pull requests, newest update first. Without a bound every page is read; with one, the walk stops at the first older pull request. */
async function readMerged(repo: string, sinceMs: number | undefined, gh: GhRunner, maxPages: number): Promise<{ events: RepoEvent[]; truncated: boolean }> {
  const events: RepoEvent[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const pulls = await ghJson(gh, [`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`], z.array(pullSchema));
    for (const pull of pulls) {
      if (sinceMs !== undefined && Date.parse(pull.updated_at) < sinceMs) return { events, truncated: false };
      const mergedAt = pull.merged_at;
      if (mergedAt === null) continue;
      events.push({
        key: `pr:${pull.number}:merged:${mergedAt}`,
        kind: 'pr-merged',
        number: pull.number,
        title: pull.title,
        url: pull.html_url,
        author: pull.user?.login ?? null,
        labels: pull.labels.map((label) => label.name),
        branch: pull.base.ref,
        sha: pull.merge_commit_sha,
        at: mergedAt,
      });
    }
    if (pulls.length < PAGE_SIZE) return { events, truncated: false };
  }
  return { events, truncated: true };
}

/** Issues, newest first. Pull requests are listed by the issues endpoint too, and are skipped. */
async function readOpened(repo: string, sinceMs: number | undefined, gh: GhRunner, maxPages: number): Promise<{ events: RepoEvent[]; truncated: boolean }> {
  const events: RepoEvent[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const issues = await ghJson(gh, [`repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=${PAGE_SIZE}&page=${page}`], z.array(issueSchema));
    for (const issue of issues) {
      if (sinceMs !== undefined && Date.parse(issue.created_at) < sinceMs) return { events, truncated: false };
      if (issue.pull_request !== undefined && issue.pull_request !== null) continue;
      events.push({
        key: `issue:${issue.number}`,
        kind: 'issue-opened',
        number: issue.number,
        title: issue.title,
        url: issue.html_url,
        author: issue.user?.login ?? null,
        labels: issue.labels.map((label) => label.name),
        branch: null,
        sha: null,
        at: issue.created_at,
      });
    }
    if (issues.length < PAGE_SIZE) return { events, truncated: false };
  }
  return { events, truncated: true };
}

/** Workflow runs, newest first. `createdFilter` is an extra query fragment such as `&created=...`, or empty. */
async function readRuns(repo: string, createdFilter: string, gh: GhRunner, maxPages: number): Promise<{ runs: GhRun[]; truncated: boolean }> {
  const runs: GhRun[] = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const body = await ghJson(gh, [`repos/${repo}/actions/runs?per_page=${PAGE_SIZE}${createdFilter}&page=${page}`], runsPageSchema);
    runs.push(...body.workflow_runs);
    if (body.workflow_runs.length < PAGE_SIZE || runs.length >= body.total_count) return { runs, truncated: false };
  }
  return { runs, truncated: true };
}

interface CiGroup {
  readonly key: string;
  readonly sha: string;
  readonly branch: string | null;
  /** Largest updated_at of the group's runs, in ms. */
  updatedMs: number;
  /** True when every run of the group has completed. */
  completed: boolean;
  /** The run with the largest updated_at; its fields describe the group's event. */
  latest: GhRun;
}

function groupKey(sha: string, branch: string | null): string {
  return `${sha}:${branch ?? ''}`;
}

/** Groups the repository's own runs by commit and branch. Runs from forks are another repository's and are dropped. */
function groupRuns(repo: string, runs: GhRun[]): CiGroup[] {
  const groups = new Map<string, CiGroup>();
  for (const run of runs) {
    if (run.head_repository?.full_name.toLowerCase() !== repo.toLowerCase()) continue;
    const key = groupKey(run.head_sha, run.head_branch);
    const updatedMs = Date.parse(run.updated_at);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { key, sha: run.head_sha, branch: run.head_branch, updatedMs, completed: run.status === 'completed', latest: run });
      continue;
    }
    group.completed = group.completed && run.status === 'completed';
    if (updatedMs > group.updatedMs) {
      group.updatedMs = updatedMs;
      group.latest = run;
    }
  }
  return [...groups.values()];
}

/**
 * The commit's combined check state from GraphQL, or null when GitHub reports none. `-f` keeps every value a string;
 * `-F` would read an all-digit sha as a number.
 */
async function rollupState(repo: string, sha: string, gh: GhRunner): Promise<string | null> {
  const [owner, name] = repo.split('/');
  const body = await ghJson(gh, ['graphql', '-f', `query=${STATUS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `oid=${sha}`], statusSchema);
  return body.data.repository?.object?.statusCheckRollup?.state ?? null;
}

/** SUCCESS passes; FAILURE and ERROR fail; anything else (PENDING, EXPECTED, no rollup) is still pending. */
function ciResult(state: string | null): 'passed' | 'failed' | 'pending' {
  if (state === 'SUCCESS') return 'passed';
  if (state === 'FAILURE' || state === 'ERROR') return 'failed';
  return 'pending';
}

function ciEvent(group: CiGroup, result: 'passed' | 'failed'): RepoEvent {
  const { latest } = group;
  return {
    key: `ci:${group.sha}:${group.branch ?? ''}:${result}`,
    kind: result === 'passed' ? 'ci-passed' : 'ci-failed',
    number: null,
    title: latest.display_title,
    url: latest.html_url,
    author: latest.actor?.login ?? null,
    labels: [],
    branch: group.branch,
    sha: group.sha,
    at: latest.updated_at,
  };
}

/**
 * A completed group needs an answer when it is unanswered, or when its first answer is at least CONFIRM_MS old and still
 * waiting for confirmation. A confirmed group needs none. A PENDING group is due a recheck every five minutes,
 * two hours at most.
 */
function answerDue(entry: CiGroupState, now: number): boolean {
  if (entry.result === undefined) return entry.unconfirmed === undefined || now - entry.unconfirmed.seenMs >= CONFIRM_MS;
  if (entry.result !== 'pending') return false;
  const pendingFor = now - (entry.pendingSinceMs ?? now);
  return now - (entry.checkedMs ?? now) >= PENDING_RECHECK_MS && pendingFor <= PENDING_LIMIT_MS;
}

/**
 * CI results for a watch read. A group is answered once its runs have all completed. A result is emitted only when a
 * second answer with the same result comes at least CONFIRM_MS after the first; a different answer starts the wait again.
 * A confirmed group is not asked again while its updated_at stays the same. While PENDING, it is asked every five minutes
 * for two hours. Oldest groups are answered first, at most GRAPHQL_PER_READ queries, confirmations included; the rest wait
 * for the next read. Returns the new state; the caller stores it.
 */
async function readCiWatch(repo: string, sinceCi: number, state: EventsState, gh: GhRunner, now: number): Promise<{ events: RepoEvent[]; truncated: boolean; ci: EventsState['ci'] }> {
  // The runs API filters by creation time only. The window starts no later than the cursor, which the caller sets from its
  // own clock read; a later clock read here must not cut off the results between the two.
  const from = new Date(Math.min(now - RUN_WINDOW_MS, sinceCi)).toISOString();
  const { runs, truncated } = await readRuns(repo, `&created=${encodeURIComponent(`>=${from}`)}`, gh, WATCH_PAGES);
  const ci: EventsState['ci'] = {};
  const due: CiGroup[] = [];
  for (const group of groupRuns(repo, runs)) {
    const prev = state.ci[group.key];
    const entry: CiGroupState = prev !== undefined && prev.updatedMs === group.updatedMs ? { ...prev } : { updatedMs: group.updatedMs };
    ci[group.key] = entry;
    if (group.completed && group.updatedMs >= sinceCi && answerDue(entry, now)) due.push(group);
  }
  due.sort((a, b) => a.updatedMs - b.updatedMs || a.key.localeCompare(b.key));

  const events: RepoEvent[] = [];
  for (const group of due.slice(0, GRAPHQL_PER_READ)) {
    const entry = ci[group.key];
    const answer = ciResult(await rollupState(repo, group.sha, gh));
    if (answer === 'pending') {
      entry.pendingSinceMs = entry.result === 'pending' ? (entry.pendingSinceMs ?? now) : now;
      entry.result = 'pending';
      entry.checkedMs = now;
      delete entry.unconfirmed;
      continue;
    }
    delete entry.result;
    delete entry.pendingSinceMs;
    delete entry.checkedMs;
    if (entry.unconfirmed?.result === answer) {
      delete entry.unconfirmed;
      entry.result = answer;
      events.push(ciEvent(group, answer));
    } else {
      entry.unconfirmed = { result: answer, seenMs: now };
    }
  }
  return { events, truncated, ci };
}

/** The newest completed groups, each answered once. No time bound, no confirmation, no state: a preview of the rule. */
async function readCiPreview(repo: string, gh: GhRunner): Promise<{ events: RepoEvent[]; truncated: boolean; ci?: undefined }> {
  const { runs, truncated } = await readRuns(repo, '', gh, PREVIEW_PAGES);
  const newest = groupRuns(repo, runs)
    .filter((group) => group.completed)
    .sort((a, b) => b.updatedMs - a.updatedMs)
    .slice(0, PREVIEW_CI_GROUPS);
  const events: RepoEvent[] = [];
  for (const group of newest) {
    const result = ciResult(await rollupState(repo, group.sha, gh));
    if (result !== 'pending') events.push(ciEvent(group, result));
  }
  return { events, truncated };
}

/**
 * Events of one repository, oldest first, only for the kinds asked. `watch` applies the bounds in `since`, the page,
 * query and budget limits, and replaces `state.ci` only after every read has succeeded. `preview` reads one page per
 * kind with no bounds and leaves `state` alone. A budget under its reserve skips the read: nothing is read, `state` is
 * kept, and `skipped` is true. `clock` is the time source, in ms since the epoch.
 */
export async function readRepoEvents(
  repo: string,
  kinds: readonly RuleEvent[],
  since: EventsSince,
  state: EventsState,
  gh: GhRunner,
  mode: ReadMode,
  clock: () => number = Date.now,
): Promise<RepoEventsResult> {
  if (!REPO_NAME.test(repo)) throw new Error(`not a GitHub repository: ${repo}`);
  if (kinds.length === 0) return { events: [], truncated: [], skipped: false };
  if (mode === 'watch') {
    const limit = await gh(['api', 'rate_limit']);
    if (limit.code !== 0) throw new Error(`gh api rate_limit failed: ${limit.stderr.trim()}`);
    if (createBudgetGate(BUDGET_RESERVE).observe(parseRateLimit(limit.stdout)).skip) return { events: [], truncated: [], skipped: true };
  }

  const watch = mode === 'watch';
  const pages = watch ? WATCH_PAGES : PREVIEW_PAGES;
  const events: RepoEvent[] = [];
  const truncated: RuleEvent[] = [];

  if (kinds.includes('pr-merged')) {
    const merged = await readMerged(repo, watch ? since.list : undefined, gh, pages);
    events.push(...merged.events);
    if (merged.truncated) truncated.push('pr-merged');
  }
  if (kinds.includes('issue-opened')) {
    const opened = await readOpened(repo, watch ? since.list : undefined, gh, pages);
    events.push(...opened.events);
    if (opened.truncated) truncated.push('issue-opened');
  }
  if (kinds.some((kind) => CI_KINDS.includes(kind))) {
    const ci = watch
      ? await readCiWatch(repo, since.ci, state, gh, clock())
      : await readCiPreview(repo, gh);
    events.push(...ci.events.filter((event) => kinds.includes(event.kind)));
    if (ci.truncated) truncated.push(...CI_KINDS.filter((kind) => kinds.includes(kind)));
    if (ci.ci !== undefined) state.ci = ci.ci;
  }

  events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.key.localeCompare(b.key));
  return { events, truncated, skipped: false };
}
