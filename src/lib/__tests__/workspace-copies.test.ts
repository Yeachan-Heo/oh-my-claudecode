import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { isAbsolute, join, relative } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createWorkspaceCopies,
  resolveWorkspaceRepos,
  strayFolderEntries,
  WorkspaceCopyError,
  type WorkspaceCopyPlan,
} from '../workspace-copies.js';

/** Git without the caller's GIT_* variables, with a fixed identity and signing off. */
function git(cwd: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return execFileSync('git', [
    '-c', 'user.name=omc-test',
    '-c', 'user.email=omc-test@example.invalid',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
}

function makeRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, ['init', '--quiet']);
  writeFileSync(join(path, 'README.md'), 'hello\n');
  git(path, ['add', '--', 'README.md']);
  git(path, ['commit', '--quiet', '-m', 'init']);
}

function hasBranch(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

function worktreeCount(repoRoot: string): number {
  return git(repoRoot, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length;
}

function plansFor(workspaceRoot: string, names: string[], branch: string | null): WorkspaceCopyPlan[] {
  return resolveWorkspaceRepos(workspaceRoot, names).map((repo) => ({
    ...repo,
    baseCommit: git(repo.repoRoot, ['rev-parse', 'HEAD']),
    branch,
  }));
}

/** Returns the WorkspaceCopyError that `fn` throws, and fails the test if it throws anything else or nothing. */
function errorOf(fn: () => unknown): WorkspaceCopyError {
  try {
    fn();
  } catch (err) {
    if (err instanceof WorkspaceCopyError) return err;
    throw err;
  }
  throw new Error('expected a WorkspaceCopyError, nothing was thrown');
}

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'omc-workspace-copies-'));
  makeRepo(join(workspace, 'backend'));
  makeRepo(join(workspace, 'frontend'));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('workspace copies', () => {
  it('creates one copy per repository, all on the planned branch', () => {
    const folder = join(workspace, 'tasks', 'login');

    const copies = createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/login'));

    expect(copies.map((copy) => copy.name)).toEqual(['backend', 'frontend']);
    for (const copy of copies) {
      expect(copy.path).toBe(join(folder, copy.name));
      expect(git(copy.path, ['branch', '--show-current'])).toBe('feat/login');
    }
  });

  it('refuses before creating anything when the branch exists in one repository only', () => {
    git(join(workspace, 'frontend'), ['branch', 'feat/login']);
    const folder = join(workspace, 'tasks', 'login');
    const plans = plansFor(workspace, ['backend', 'frontend'], 'feat/login');

    const error = errorOf(() => createWorkspaceCopies(folder, plans));

    expect(error.code).toBe('workspace_branch_exists');
    expect(error.message).toBe('workspace_branch_exists: feat/login in frontend');
    expect(existsSync(folder)).toBe(false);
    expect(hasBranch(join(workspace, 'backend'), 'feat/login')).toBe(false);
    expect(worktreeCount(join(workspace, 'backend'))).toBe(1);
  });

  it('keeps a branch that another process creates after the check', () => {
    const folder = join(workspace, 'tasks', 'login');
    const plans = plansFor(workspace, ['backend', 'frontend'], 'feat/login');
    const frontend = join(workspace, 'frontend');
    const frontendBase = git(frontend, ['rev-parse', 'HEAD']);

    const error = errorOf(() => createWorkspaceCopies(folder, plans, () => {
      git(frontend, ['branch', 'feat/login', frontendBase]);
    }));

    expect(error.code).toBe('workspace_copy_failed');
    expect(error.message.startsWith('workspace_copy_failed: frontend: ')).toBe(true);
    expect(error.leftovers).toEqual([]);
    expect(existsSync(folder)).toBe(false);
    expect(worktreeCount(join(workspace, 'backend'))).toBe(1);
    expect(hasBranch(join(workspace, 'backend'), 'feat/login')).toBe(false);
    expect(worktreeCount(frontend)).toBe(1);
    expect(hasBranch(frontend, 'feat/login')).toBe(true);
  });

  it('resolves a relative folder against process.cwd() and returns absolute copy paths', () => {
    const folder = join(workspace, 'tasks', 'login');
    const copies = createWorkspaceCopies(
      relative(process.cwd(), folder),
      plansFor(workspace, ['backend', 'frontend'], 'feat/login'),
    );

    for (const copy of copies) {
      expect(isAbsolute(copy.path)).toBe(true);
      expect(copy.path).toBe(join(folder, copy.name));
      expect(git(copy.path, ['branch', '--show-current'])).toBe('feat/login');
    }
    expect(worktreeCount(join(workspace, 'backend'))).toBe(2);
  });

  it('removes the copies made so far when a later copy cannot be created', () => {
    const folder = join(workspace, 'tasks', 'login');
    const plans = plansFor(workspace, ['backend', 'frontend'], 'feat/login');
    // git refuses to point a new branch at an object it does not have, so frontend fails after its folder was made.
    plans[1] = { ...plans[1], baseCommit: '1'.repeat(plans[1].baseCommit.length) };

    const error = errorOf(() => createWorkspaceCopies(folder, plans));

    expect(error.code).toBe('workspace_copy_failed');
    expect(error.message.startsWith('workspace_copy_failed: frontend: ')).toBe(true);
    expect(error.leftovers).toEqual([]);
    expect(existsSync(folder)).toBe(false);
    for (const repo of ['backend', 'frontend']) {
      const repoRoot = join(workspace, repo);
      expect(worktreeCount(repoRoot)).toBe(1);
      expect(hasBranch(repoRoot, 'feat/login')).toBe(false);
    }
  });

  it('rejects a path outside the workspace, a missing repository, a plain folder and a repeated name', () => {
    mkdirSync(join(workspace, 'notes'));
    mkdirSync(join(workspace, 'other'));
    makeRepo(join(workspace, 'other', 'backend'));

    expect(errorOf(() => resolveWorkspaceRepos(workspace, ['../x'])).code).toBe('workspace_repo_outside');
    expect(errorOf(() => resolveWorkspaceRepos(workspace, [join(workspace, 'backend')])).code).toBe('workspace_repo_outside');
    expect(errorOf(() => resolveWorkspaceRepos(workspace, ['notes'])).code).toBe('workspace_repo_not_git');
    expect(errorOf(() => resolveWorkspaceRepos(workspace, ['missing'])).code).toBe('workspace_repo_not_git');
    expect(errorOf(() => resolveWorkspaceRepos(workspace, ['backend', 'other/backend'])).code).toBe('workspace_repo_duplicate');
    expect(errorOf(() => resolveWorkspaceRepos(workspace, [])).code).toBe('workspace_repos_invalid');
  });

  it('reports stray entries, ignoring a .claude folder with only local settings', () => {
    const folder = join(workspace, 'tasks', 'login');
    const allowed = ['backend', 'frontend'];
    mkdirSync(join(folder, '.claude'), { recursive: true });
    expect(strayFolderEntries(folder, allowed)).toEqual([]);

    writeFileSync(join(folder, '.claude', 'settings.local.json'), '{}\n');
    expect(strayFolderEntries(folder, allowed)).toEqual([]);

    writeFileSync(join(folder, '.claude', 'notes.md'), 'notes\n');
    expect(strayFolderEntries(folder, allowed)).toEqual(['.claude']);
  });
});
