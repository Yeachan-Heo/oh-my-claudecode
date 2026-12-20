/**
 * The only path to GitHub for verify-pr. gh keeps its own credentials; request bodies go through stdin,
 * never through argv, and errors carry gh's stderr without the request body.
 */
import { execFileSync } from 'node:child_process';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function assertRepo(repo: string): string {
  if (!REPO.test(repo)) throw new Error(`repository must be owner/name, got: ${repo}`);
  return repo;
}

/** Runs gh with `args`; `input` is written to its stdin. Returns stdout. */
export function runGh(args: readonly string[], input?: string): string {
  try {
    return execFileSync('gh', [...args], {
      encoding: 'utf8',
      input,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr ?? '';
    throw new Error(`gh ${args[0]} ${args[1] ?? ''} failed: ${stderr.trim() || (error as Error).message}`);
  }
}

/** Parses the JSON body of `gh api` (the API returns JSON for every path verify-pr reads). */
export function ghApiJson<T = unknown>(path: string, extra: readonly string[] = []): T {
  return JSON.parse(runGh(['api', path, ...extra])) as T;
}
