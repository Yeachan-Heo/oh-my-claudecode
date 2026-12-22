/**
 * Git process helpers shared by integration-branch planning, status and publication.
 */

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const GIT_TIMEOUT_MS = 60_000;
export const GIT_FETCH_TIMEOUT_MS = 300_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export class IntegrationBranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationBranchError';
  }
}

export interface GitRun {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * The process environment without the variables that point git at another repository, index or object store. A git hook
 * exports them for its own checkout and they would redirect every command here (the same list as features/lookout/workspace.ts).
 */
function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
    delete env[key];
  }
  return env;
}

/** Run git and return its exit status and output. Throws only when git cannot run or does not finish in time. */
export function runGit(cwd: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): GitRun {
  const result = spawnSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: gitEnv(),
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (result.error) {
    throw new IntegrationBranchError(`git ${args[0]} did not complete: ${result.error.message}`);
  }
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
}

/** Run git and return trimmed stdout; a non-zero exit becomes an error with git's own message. */
export function git(cwd: string, args: readonly string[], timeoutMs?: number): string {
  const run = runGit(cwd, args, timeoutMs);
  if (run.status !== 0) {
    throw new IntegrationBranchError(run.stderr.trim() || run.stdout.trim() || `git ${args[0]} failed`);
  }
  return run.stdout.trim();
}

export function repositoryRoot(repoPath: string): string {
  const run = runGit(resolve(repoPath), ['rev-parse', '--show-toplevel']);
  if (run.status !== 0) {
    throw new IntegrationBranchError(`not inside a git repository: ${repoPath}`);
  }
  return realpathSync(run.stdout.trim());
}

export function resolveCommit(repo: string, ref: string): string {
  const run = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (run.status !== 0) {
    throw new IntegrationBranchError(`ref \`${ref}\` does not resolve to a commit`);
  }
  return run.stdout.trim();
}

export function resolveOptionalCommit(repo: string, ref: string): string | null {
  const run = runGit(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return run.status === 0 ? run.stdout.trim() : null;
}

export function resolveTree(repo: string, commitSha: string): string {
  return git(repo, ['rev-parse', '--verify', `${commitSha}^{tree}`]);
}

export function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  return runGit(repo, ['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}
