import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { configureIntegrationBranch } from '../index.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgSign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function isAncestor(repo: string, ancestor: string, descendant: string): boolean {
  try {
    git(repo, 'merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

export function commitFile(repo: string, path: string, content: string, message: string): string {
  writeFileSync(join(repo, path), content);
  git(repo, 'add', '--', path);
  git(repo, 'commit', '-q', '-m', message);
  return git(repo, 'rev-parse', 'HEAD');
}

export function worktreeCount(repo: string): number {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree ')).length;
}

let root = '';

export function setupFixture(): string {
  // The feature runs git with the process environment: a merge commit needs an identity,
  // and CI runners have no global git identity.
  vi.stubEnv('GIT_AUTHOR_NAME', 'Test');
  vi.stubEnv('GIT_AUTHOR_EMAIL', 'test@example.invalid');
  vi.stubEnv('GIT_COMMITTER_NAME', 'Test');
  vi.stubEnv('GIT_COMMITTER_EMAIL', 'test@example.invalid');
  root = mkdtempSync(join(tmpdir(), 'omc-integration-branch-test-'));
  return root;
}

export function cleanupFixture(): void {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
}

/** A repository on `main` whose `.omc/` state root is git-ignored unless `ignoreOmc` is false. */
export function createRepo(ignoreOmc = true): string {
  const repo = join(root, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), ignoreOmc ? '.omc/\n' : '');
  git(repo, 'add', '.gitignore');
  git(repo, 'commit', '-q', '-m', 'init');
  return repo;
}

/** `main` with branches `a` and `b`, each adding a file of its own. */
export function scenarioRepo(): string {
  const repo = createRepo();
  commitFile(repo, 'base.txt', 'base\n', 'base');
  git(repo, 'checkout', '-q', '-b', 'a');
  commitFile(repo, 'a.txt', 'a\n', 'a');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'checkout', '-q', '-b', 'b');
  commitFile(repo, 'b.txt', 'b\n', 'b');
  git(repo, 'checkout', '-q', 'main');
  return repo;
}

export function configure(repo: string, sourceRefs: string[] = ['a', 'b'], replace = false) {
  return configureIntegrationBranch({
    repoPath: repo,
    baseRef: 'main',
    integrationBranch: 'integration',
    sourceRefs,
    replace,
  });
}
