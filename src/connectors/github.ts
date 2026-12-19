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

/** Runs `gh api -X GET <args>` and returns the parsed JSON body. A missing `gh` binary is reported with `missing` set. */
export function ghApiGet(args: string[], env: NodeJS.ProcessEnv): Promise<unknown> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      ['api', '-X', 'GET', ...args],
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
  const parts = parsed.pathname.split('/').filter((part) => part !== '');
  if (parts.length !== 4 || (parts[2] !== 'issues' && parts[2] !== 'pull')) return null;
  const [owner, repo, , number] = parts;
  if (!NAME_PART.test(owner) || !NAME_PART.test(repo) || !/^\d+$/.test(number)) return null;
  return { owner, repo, number: Number(number) };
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

export interface ReplyComment {
  id: number;
  url: string;
  author: string | null;
  created_at: string;
  updated_at: string;
}

const COMMENT_PAGE_SIZE = 100;
const COMMENT_MAX_PAGES = 10;

/** Issue comments updated at or after `since`, read page by page with GET. Comment bodies are not kept. */
export async function commentsSince(ref: IssueRef, since: string, env: NodeJS.ProcessEnv): Promise<ReplyComment[]> {
  const rows: ReplyComment[] = [];
  for (let page = 1; page <= COMMENT_MAX_PAGES; page += 1) {
    const path = `repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments?since=${encodeURIComponent(since)}&per_page=${COMMENT_PAGE_SIZE}&page=${page}`;
    const body = await ghApiGet([path], env);
    if (!Array.isArray(body)) throw new GhError('gh api comments response is not a list', false);
    for (const item of body as Record<string, unknown>[]) {
      const user = item.user as { login?: unknown } | null | undefined;
      if (typeof item.id !== 'number' || typeof item.html_url !== 'string' || typeof item.updated_at !== 'string') {
        throw new GhError('gh api comment has no id, URL or update time', false);
      }
      rows.push({
        id: item.id,
        url: item.html_url,
        author: typeof user?.login === 'string' ? user.login : null,
        created_at: String(item.created_at ?? ''),
        updated_at: item.updated_at,
      });
    }
    if (body.length < COMMENT_PAGE_SIZE) return rows;
  }
  throw new GhError(`more than ${COMMENT_MAX_PAGES * COMMENT_PAGE_SIZE} comments since the cursor; move --since forward`, false);
}

export interface RepoSearchItem {
  full_name: string;
  html_url: string;
  stargazers_count: number;
  description: string | null;
}

/** The first page of public repository search results for a query. */
export async function searchRepositories(query: string, env: NodeJS.ProcessEnv): Promise<RepoSearchItem[]> {
  const body = (await ghApiGet(['search/repositories', '-f', `q=${query}`, '-f', 'per_page=10'], env)) as {
    items?: unknown;
  };
  if (!Array.isArray(body.items)) throw new GhError('gh api search/repositories has no items list', false);
  return body.items.map((item) => {
    const row = item as Partial<RepoSearchItem>;
    if (typeof row.full_name !== 'string' || typeof row.html_url !== 'string' || typeof row.stargazers_count !== 'number') {
      throw new GhError('gh api search/repositories returned a repository without name, URL or stars', false);
    }
    return {
      full_name: row.full_name,
      html_url: row.html_url,
      stargazers_count: row.stargazers_count,
      description: typeof row.description === 'string' ? row.description : null,
    };
  });
}
