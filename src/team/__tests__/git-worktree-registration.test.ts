import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { cleanupTeamWorktrees, ensureWorkerWorktree, removeWorkerWorktree } from '../git-worktree.js';

const teamName = 'registration';
const workerName = 'worker1';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe' }).trim();
}

function initRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  writeFileSync(join(dir, 'README.md'), '# Test\n');
  git(dir, ['add', 'README.md']);
  git(dir, ['commit', '--quiet', '-m', 'Initial commit']);
  return realpathSync(dir);
}

function branchExists(repo: string, branch: string): boolean {
  try {
    git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

describe('worktree registration follows the repository that created it', () => {
  let base: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'wt-registration-')));
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /** A superproject with submodule `mod`. The team state root is the superproject's .omc; the worktrees register in the submodule. */
  function submoduleSetup(): { superRepo: string; sub: string } {
    const moduleSource = initRepo(join(base, 'module-src'));
    const superRepo = initRepo(join(base, 'super'));
    git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', moduleSource, 'mod']);
    git(superRepo, ['commit', '--quiet', '-m', 'Add submodule']);
    const sub = realpathSync(join(superRepo, 'mod'));
    git(sub, ['config', 'user.email', 'test@example.com']);
    git(sub, ['config', 'user.name', 'Test']);
    return { superRepo, sub };
  }

  it('preserves a submodule worker worktree with commits, whether cleanup runs from the superproject or the submodule', () => {
    const { superRepo, sub } = submoduleSetup();
    const info = ensureWorkerWorktree(teamName, workerName, sub, { mode: 'named' })!;
    writeFileSync(join(info.path, 'work.txt'), 'worker change\n');
    git(info.path, ['add', 'work.txt']);
    git(info.path, ['commit', '--quiet', '-m', 'Worker change']);

    for (const callerCwd of [superRepo, sub]) {
      const result = cleanupTeamWorktrees(teamName, callerCwd);
      expect(result.removed).toEqual([]);
      expect(result.preserved).toHaveLength(1);
      expect(result.preserved[0]?.reason).toMatch(/^worktree_unmerged/);
      expect(existsSync(join(info.path, 'work.txt'))).toBe(true);
      expect(branchExists(sub, info.branch)).toBe(true);
    }
  });

  it('removes a submodule worker worktree without commits, together with its branch in the submodule', () => {
    const { superRepo, sub } = submoduleSetup();
    const info = ensureWorkerWorktree(teamName, workerName, sub, { mode: 'named' })!;

    expect(cleanupTeamWorktrees(teamName, superRepo)).toEqual({ removed: [workerName], preserved: [] });
    expect(existsSync(info.path)).toBe(false);
    expect(branchExists(sub, info.branch)).toBe(false);
  });

  it('keeps a worktree whose .git file names another repository and does not delete its directory', () => {
    const repo = initRepo(join(base, 'repo'));
    const other = initRepo(join(base, 'other'));
    const wtPath = join(repo, '.omc', 'team', teamName, 'worktrees', workerName);
    mkdirSync(dirname(wtPath), { recursive: true });
    git(other, ['worktree', 'add', '--detach', wtPath, 'HEAD']);

    expect(() => removeWorkerWorktree(teamName, workerName, repo)).toThrow(/worktree_foreign_registration/);
    expect(existsSync(join(wtPath, '.git'))).toBe(true);
    expect(git(other, ['worktree', 'list', '--porcelain'])).toContain(`worktree ${wtPath}`);
  });

  it('starts from a subdirectory, records the git root, and removes the same worktree when shut down from the root', () => {
    const repo = initRepo(join(base, 'repo'));
    mkdirSync(join(repo, 'pkg'));
    writeFileSync(join(repo, 'pkg', 'index.ts'), 'export {};\n');
    git(repo, ['add', 'pkg/index.ts']);
    git(repo, ['commit', '--quiet', '-m', 'Add package']);

    const info = ensureWorkerWorktree(teamName, workerName, join(repo, 'pkg'), { mode: 'detached' })!;
    expect(info.repoRoot).toBe(repo);
    expect(info.path).toBe(join(repo, '.omc', 'team', teamName, 'worktrees', workerName));

    expect(cleanupTeamWorktrees(teamName, repo)).toEqual({ removed: [workerName], preserved: [] });
    expect(existsSync(info.path)).toBe(false);
  });

  /** Rewrites the recorded repoRoot of every worker entry, as when the repository that created the worktree has moved or been deleted. */
  function recordRepoRoot(repo: string, repoRoot: string): void {
    const metadataPath = join(repo, '.omc', 'state', 'team', teamName, 'worktrees.json');
    const entries = JSON.parse(readFileSync(metadataPath, 'utf-8')) as Array<{ repoRoot?: string }>;
    for (const entry of entries) entry.repoRoot = repoRoot;
    writeFileSync(metadataPath, JSON.stringify(entries), 'utf-8');
  }

  it('removes a clean worktree whose recorded repoRoot is gone, using the leader repository', () => {
    const repo = initRepo(join(base, 'repo'));
    const info = ensureWorkerWorktree(teamName, workerName, repo, { mode: 'named' })!;
    recordRepoRoot(repo, join(base, 'gone'));

    expect(() => removeWorkerWorktree(teamName, workerName, repo, repo)).not.toThrow();
    expect(existsSync(info.path)).toBe(false);
  });

  it('refuses a registration of another repository with instructions when the recorded repoRoot is gone', () => {
    const repo = initRepo(join(base, 'repo'));
    const other = initRepo(join(base, 'other'));
    const info = ensureWorkerWorktree(teamName, workerName, repo, { mode: 'named' })!;
    recordRepoRoot(repo, join(base, 'gone'));

    expect(() => removeWorkerWorktree(teamName, workerName, repo, other)).toThrow(
      /worktree_foreign_registration.*remove that directory by hand, then retry the team shutdown/,
    );
    expect(existsSync(join(info.path, '.git'))).toBe(true);
  });
});
