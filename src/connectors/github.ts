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
