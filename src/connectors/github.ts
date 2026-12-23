/**
 * Read-only GitHub route through `gh api` (GET only).
 * Every call passes `-X GET` explicitly, so a field flag never turns a read into a POST.
 */

import { execFile } from 'node:child_process';

export const GH_TIMEOUT_MS = 30_000;

export class GhError extends Error {
  constructor(
    message: string,
    readonly missing: boolean,
  ) {
    super(message);
  }
}

/** Runs `gh api --hostname github.com -X GET <args>` and returns the parsed JSON body. A missing `gh` binary is reported with `missing` set. */
export function ghApiGet(args: string[], env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      ['api', '--hostname', 'github.com', '-X', 'GET', ...args],
      { env, timeout: GH_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
          reject(
            new GhError(
              missing ? 'gh is not on PATH. Install the GitHub CLI and run `gh auth login`.' : `gh api failed: ${error.message}`,
              missing,
            ),
          );
          return;
        }
        try {
          resolve(JSON.parse(String(stdout)));
        } catch {
          reject(new GhError('gh api did not return JSON', false));
        }
      },
    );
  });
}

export interface IssueRef {
  owner: string;
  repo: string;
  number: number;
  /** `pull` for a /pull/<n> URL. repliesSince also reads a pull request named by an /issues/<n> URL. */
  kind: 'issue' | 'pull';
}

const NAME_PART = /^[A-Za-z0-9_.-]+$/;

/** The issue or pull request named by an https://github.com/<owner>/<repo>/(issues|pull)/<n> URL, or null. */
export function parseGithubIssueUrl(url: string): IssueRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
  // A login or password in the URL would reach the cursor file and the output, so such a URL is not an issue reference.
  if (parsed.username !== '' || parsed.password !== '') return null;
  const parts = parsed.pathname.split('/').filter((part) => part !== '');
  if (parts.length !== 4 || (parts[2] !== 'issues' && parts[2] !== 'pull')) return null;
  const [owner, repo, , number] = parts;
  if (!NAME_PART.test(owner) || !NAME_PART.test(repo) || !/^\d+$/.test(number)) return null;
  return { owner, repo, number: Number(number), kind: parts[2] === 'pull' ? 'pull' : 'issue' };
}

export interface IssueMetadata {
  kind: 'issue' | 'pull_request';
  number: number;
  title: string;
  state: string;
  comments: number;
  updated_at: string;
  html_url: string;
  author: string | null;
}

/** Title, state, counts and times of an issue or pull request. The body is not read. */
export async function issueMetadata(ref: IssueRef, env: NodeJS.ProcessEnv): Promise<IssueMetadata> {
  const body = (await ghApiGet([`repos/${ref.owner}/${ref.repo}/issues/${ref.number}`], env)) as Record<string, unknown>;
  const user = body.user as { login?: unknown } | null | undefined;
  if (typeof body.title !== 'string' || typeof body.state !== 'string' || typeof body.comments !== 'number') {
    throw new GhError('gh api issue response has no title, state or comment count', false);
  }
  return {
    kind: body.pull_request ? 'pull_request' : 'issue',
    number: ref.number,
    title: body.title,
    state: body.state,
    comments: body.comments,
    updated_at: String(body.updated_at ?? ''),
    html_url: String(body.html_url ?? ''),
    author: typeof user?.login === 'string' ? user.login : null,
  };
}

/**
 * Refuses a repository that is private or whose visibility is unknown: the public probe and the reply monitor read public repositories
 * only, as their names and the source map say.
 */
export async function assertPublicRepo(ref: IssueRef, env: NodeJS.ProcessEnv): Promise<void> {
  const body = (await ghApiGet([`repos/${ref.owner}/${ref.repo}`], env)) as Record<string, unknown>;
  if (body.private !== false) {
    throw new GhError(`${ref.owner}/${ref.repo} is private or its visibility is unknown; these commands read public repositories only`, false);
  }
}

/**
 * One item of a reply stream. `at` is when the item became visible: its creation time, or for a review and for a review comment the
 * submission time of its review. Bodies are not kept.
 */
export interface ReplyItem {
  kind: 'issue_comment' | 'review_comment' | 'review';
  id: number;
  url: string;
  author: string | null;
  at: string;
}

const LIST_PAGE_SIZE = 100;
const LIST_MAX_PAGES = 10;

function loginOf(item: Record<string, unknown>): string | null {
  const user = item.user as { login?: unknown } | null | undefined;
  return typeof user?.login === 'string' ? user.login : null;
}

/** Reads every page of a GET list. `read` maps one item to a row, or returns null to leave it out. */
async function listPages(
  pathFor: (page: number) => string,
  env: NodeJS.ProcessEnv,
  read: (item: Record<string, unknown>) => ReplyItem | null,
): Promise<ReplyItem[]> {
  const rows: ReplyItem[] = [];
  for (let page = 1; page <= LIST_MAX_PAGES; page += 1) {
    const body = await ghApiGet([pathFor(page)], env);
    if (!Array.isArray(body)) throw new GhError('gh api list response is not a list', false);
    for (const item of body as Record<string, unknown>[]) {
      const row = read(item);
      if (row) rows.push(row);
    }
    if (body.length < LIST_PAGE_SIZE) return rows;
  }
  // Every page was full. Exactly 1000 items fill all ten pages, so probe one more page and reject only when it has items.
  const next = await ghApiGet([pathFor(LIST_MAX_PAGES + 1)], env);
  if (!Array.isArray(next)) throw new GhError('gh api list response is not a list', false);
  if (next.length === 0) return rows;
  throw new GhError(
    `gh api list has more than ${LIST_MAX_PAGES * LIST_PAGE_SIZE} items; the reply monitor stops rather than skip some. A later --since skips older issue comments; review comments and reviews are read whole.`,
    false,
  );
}

function readComment(kind: 'issue_comment' | 'review_comment'): (item: Record<string, unknown>) => ReplyItem {
  return (item) => {
    if (typeof item.id !== 'number' || typeof item.html_url !== 'string' || typeof item.created_at !== 'string') {
      throw new GhError('gh api comment has no id, URL or creation time', false);
    }
    return { kind, id: item.id, url: item.html_url, author: loginOf(item), at: item.created_at };
  };
}

/** A pending review has no submitted_at; only its author can see it, so it is left out. */
function readReview(item: Record<string, unknown>): ReplyItem | null {
  if (typeof item.id !== 'number' || typeof item.html_url !== 'string') {
    throw new GhError('gh api review has no id or URL', false);
  }
  if (item.submitted_at === null || item.submitted_at === undefined) return null;
  if (typeof item.submitted_at !== 'string') throw new GhError('gh api review has no submission time', false);
  return { kind: 'review', id: item.id, url: item.html_url, author: loginOf(item), at: item.submitted_at };
}

/**
 * A review comment becomes visible with its review, so it is timed by the review's submission time. A comment whose review is not
 * submitted (pending, or not among the reviews) is left out. A comment without a review is timed by its creation.
 */
function readReviewComment(submittedAt: ReadonlyMap<number, string>): (item: Record<string, unknown>) => ReplyItem | null {
  const read = readComment('review_comment');
  return (item) => {
    const row = read(item);
    if (typeof item.pull_request_review_id !== 'number') return row;
    const at = submittedAt.get(item.pull_request_review_id);
    return at === undefined ? null : { ...row, at };
  };
}

/** The key of one reply item: its kind and id. */
export function replyKey(item: Pick<ReplyItem, 'kind' | 'id'>): string {
  return `${item.kind}:${item.id}`;
}

/**
 * True when the issue payload names a pull request. An /issues/<n> URL can name one too: its payload carries pull_request.
 */
async function isPullRequest(ref: IssueRef, env: NodeJS.ProcessEnv): Promise<boolean> {
  const body = (await ghApiGet([`repos/${ref.owner}/${ref.repo}/issues/${ref.number}`], env)) as { pull_request?: unknown } | null;
  return Boolean(body?.pull_request);
}

/**
 * The reply stream after `since`: the issue comments and, for a pull request, its reviews and review comments. An item whose visible
 * time (see ReplyItem) is after `since` is returned, and so is one at the same second as `since` unless its key is in `seenAtSince` (the
 * items the last run already reported at that second). An item visible after `boundary` is left for the next poll: a later list in this
 * poll may see a newer item and must not let the cursor skip an item an earlier list did not see. Each item is returned once, ordered by
 * its visible time. Only GET calls are made.
 */
export async function repliesSince(
  ref: IssueRef,
  since: string,
  env: NodeJS.ProcessEnv,
  seenAtSince: ReadonlySet<string> = new Set(),
  boundary?: string,
): Promise<ReplyItem[]> {
  const repo = `repos/${ref.owner}/${ref.repo}`;
  // The since filter of the issue comment list is on the update time, a superset of the creation time, so no new comment is missed.
  const timed = `since=${encodeURIComponent(since)}&per_page=${LIST_PAGE_SIZE}`;
  const rows = await listPages((page) => `${repo}/issues/${ref.number}/comments?${timed}&page=${page}`, env, readComment('issue_comment'));
  // A /pull/<n> URL names a pull request; an /issues/<n> URL is checked, since the same number can be a pull request.
  if (ref.kind === 'pull' || (await isPullRequest(ref, env))) {
    // Reviews and review comments are read whole: a review comment's time is its review's submission, and the update time that the
    // since filter follows need not move when a pending review is submitted.
    const reviews = await listPages((page) => `${repo}/pulls/${ref.number}/reviews?per_page=${LIST_PAGE_SIZE}&page=${page}`, env, readReview);
    const submittedAt = new Map(reviews.map((row): [number, string] => [row.id, row.at]));
    rows.push(...reviews);
    rows.push(...(await listPages((page) => `${repo}/pulls/${ref.number}/comments?per_page=${LIST_PAGE_SIZE}&page=${page}`, env, readReviewComment(submittedAt))));
  }
  const start = Date.parse(since);
  const cutoff = boundary === undefined ? Number.POSITIVE_INFINITY : Date.parse(boundary);
  const seen = new Set<string>();
  return rows
    .filter((row) => Date.parse(row.at) <= cutoff)
    .filter((row) => {
      const at = Date.parse(row.at);
      return at > start || (at === start && !seenAtSince.has(replyKey(row)));
    })
    .filter((row) => {
      const key = replyKey(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.kind.localeCompare(b.kind) || a.id - b.id);
}

export interface RepoSearchItem {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  description: string | null;
}

/** The first page of public repository search results for a query. Private and internal repositories are left out. */
export async function searchRepositories(query: string, env: NodeJS.ProcessEnv): Promise<RepoSearchItem[]> {
  const body = (await ghApiGet(['search/repositories', '-f', `q=${query}`, '-f', 'per_page=10'], env)) as {
    items?: unknown;
  };
  if (!Array.isArray(body.items)) throw new GhError('gh api search/repositories has no items list', false);
  return body.items.flatMap((item): RepoSearchItem[] => {
    const row = item as Partial<RepoSearchItem> & { private?: unknown; visibility?: unknown };
    if (typeof row.full_name !== 'string' || typeof row.html_url !== 'string' || typeof row.stargazers_count !== 'number') {
      throw new GhError('gh api search/repositories returned a repository without name, URL or stars', false);
    }
    // An authenticated search can return private and internal repositories. Their names and descriptions must not reach a card or brief.
    const isPublic = row.visibility === 'public'
      ? row.private !== true
      : row.visibility === undefined && row.private === false;
    if (!isPublic) return [];
    return [{
      full_name: row.full_name,
      html_url: row.html_url,
      stargazers_count: row.stargazers_count,
      description: typeof row.description === 'string' ? row.description : null,
    }];
  });
}
