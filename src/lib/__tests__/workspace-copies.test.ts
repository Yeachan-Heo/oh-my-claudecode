import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { isAbsolute, join, relative } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  workspace = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-workspace-copies-')));
  makeRepo(join(workspace, 'backend'));
  makeRepo(join(workspace, 'frontend'));
});

afterEach(() => {
  vi.unstubAllEnvs();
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

  it('refuses a path git still has registered after its folder was deleted, and succeeds after git worktree prune', () => {
    const folder = join(workspace, 'tasks', 'login');
    createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/login'));
    rmSync(folder, { recursive: true, force: true });

    const plans = plansFor(workspace, ['backend', 'frontend'], 'feat/other');
    const error = errorOf(() => createWorkspaceCopies(folder, plans));

    expect(error.code).toBe('workspace_copy_registered');
    expect(error.message).toContain('backend');
    expect(error.message).toContain(`run "git worktree prune" in ${plans[0].repoRoot}`);
    expect(existsSync(folder)).toBe(false);
    for (const repo of ['backend', 'frontend']) {
      expect(hasBranch(join(workspace, repo), 'feat/other')).toBe(false);
    }

    for (const repo of ['backend', 'frontend']) {
      git(join(workspace, repo), ['worktree', 'prune']);
    }
    const copies = createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/other'));
    for (const copy of copies) {
      expect(git(copy.path, ['branch', '--show-current'])).toBe('feat/other');
    }
  });

  it('reports a failed worktree listing with git\'s own error and keeps the registration', () => {
    const folder = join(workspace, 'tasks', 'login');
    createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/login'));
    rmSync(folder, { recursive: true, force: true });
    const plans = plansFor(workspace, ['backend', 'frontend'], 'feat/other');
    // An unreadable global config makes every git command fail, including git worktree list.
    const home = join(workspace, 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), '[unterminated\n');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);

    const error = errorOf(() => createWorkspaceCopies(folder, plans));
    vi.unstubAllEnvs();

    expect(error.code).toBe('workspace_worktree_list_failed');
    expect(error.message).toContain('bad config');
    expect(error.message).not.toContain('workspace_copy_registered');
    expect(existsSync(folder)).toBe(false);
    expect(worktreeCount(join(workspace, 'backend'))).toBe(2);
    expect(hasBranch(join(workspace, 'backend'), 'feat/other')).toBe(false);
  });

  it('ignores GIT_DIR from the environment: plain folders stay rejected and copies go to the named repositories', () => {
    // A git hook exports GIT_DIR for its own checkout; it must not redirect the repository check or the copies.
    const folder = join(workspace, 'tasks', 'login');
    mkdirSync(join(workspace, 'notes'));
    vi.stubEnv('GIT_DIR', join(workspace, 'frontend', '.git'));

    expect(errorOf(() => resolveWorkspaceRepos(workspace, ['notes'])).code).toBe('workspace_repo_not_git');
    const copies = createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/login'));

    expect(copies.map((copy) => copy.repoRoot)).toEqual([join(workspace, 'backend'), join(workspace, 'frontend')]);
    for (const copy of copies) {
      expect(git(copy.path, ['branch', '--show-current'])).toBe('feat/login');
    }
    expect(worktreeCount(join(workspace, 'backend'))).toBe(2);
    expect(worktreeCount(join(workspace, 'frontend'))).toBe(2);
  });

  it.skipIf(process.platform === 'win32')('rolls back when a post-checkout hook makes git worktree add fail', () => {
    const frontend = join(workspace, 'frontend');
    const hooks = join(frontend, '.git', 'hooks');
    const hook = join(hooks, 'post-checkout');
    // Local config: only frontend runs the hook. git runs post-checkout inside worktree add and returns its exit status.
    git(frontend, ['config', 'core.hooksPath', hooks]);
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    const folder = join(workspace, 'tasks', 'login');

    const error = errorOf(() => createWorkspaceCopies(folder, plansFor(workspace, ['backend', 'frontend'], 'feat/login')));

    expect(error.code).toBe('workspace_copy_failed');
    expect(error.message.startsWith('workspace_copy_failed: frontend: ')).toBe(true);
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
