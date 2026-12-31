import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as providers from '../../../providers/index.js';
import { readWorkspaceMarkerConfig } from '../../../lib/worktree-paths.js';
import {
  createTaskFolder,
  removeTaskFolder,
  type TaskFolderCreateOptions,
  type TaskFolderCreateResult,
} from '../index.js';

// Replaces the process list: the blockers must not depend on the processes running on this machine.
const processState = vi.hoisted(() => ({ cwds: [] as string[], complete: true }));
vi.mock('../../../lib/process-cwd.js', () => ({
  processCwds: () => ({ cwds: [...processState.cwds], complete: processState.complete }),
}));

// Counts resolveForkSource calls and can replace its answer; the default is the real function.
const forkState = vi.hoisted(() => ({
  calls: 0,
  override: null as null | ((...args: unknown[]) => unknown),
}));
vi.mock('../../../cli/commands/fork-source.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../cli/commands/fork-source.js')>();
  return {
    ...actual,
    resolveForkSource: (...args: Parameters<typeof actual.resolveForkSource>) => {
      forkState.calls += 1;
      if (forkState.override) return forkState.override(...args) as ReturnType<typeof actual.resolveForkSource>;
      return actual.resolveForkSource(...args);
    },
  };
});

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'task-folder-test-')));
  home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  processState.cwds = [];
  processState.complete = true;
  forkState.calls = 0;
  forkState.override = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: 'pipe' }).trim();
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A repository on `main` with one commit. */
function makeRepo(path: string): void {
  mkdirSync(path, { recursive: true });
  git(path, 'init', '-q', '-b', 'main');
  write(join(path, 'README.md'), 'base\n');
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'base');
}

/** A workspace folder with a `.omc-workspace` marker and the given repositories. */
function makeWorkspace(name = 'shop', repos = ['backend', 'frontend']): string {
  const workspace = join(root, name);
  write(join(workspace, '.omc-workspace'), '{}\n');
  for (const repo of repos) makeRepo(join(workspace, repo));
  return workspace;
}

function createTask(workspace: string, options: Partial<TaskFolderCreateOptions> = {}): TaskFolderCreateResult {
  return createTaskFolder({
    name: 'login',
    cwd: workspace,
    path: join(root, 'out'),
    repos: ['backend', 'frontend'],
    ...options,
  });
}

function folderOf(workspace: string, name: string): string {
  return join(root, 'out', 'task', `${basename(workspace)}-${name}`);
}

function removeFrom(workspace: string, target: string) {
  return removeTaskFolder({ target, cwd: workspace });
}

/** Paths of the worktrees git lists for a repository. */
function listedWorktrees(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

describe('task folder creation', () => {
  it('creates one copy per repository and records the repositories in the marker', () => {
    const workspace = makeWorkspace();

    const result = createTask(workspace);

    expect(result.folder).toBe(folderOf(workspace, 'login'));
    expect(result.copies.map((copy) => copy.name)).toEqual(['backend', 'frontend']);
    expect(result.branch).toBe('feat/login');
    expect(readWorkspaceMarkerConfig(result.folder).repos).toEqual(['backend', 'frontend']);
    expect(git(join(result.folder, 'frontend'), 'branch', '--show-current')).toBe('feat/login');
  });

  it('creates copies of the same repositories when started from a task folder', () => {
    const workspace = makeWorkspace();
    const first = createTask(workspace);

    const second = createTask(workspace, { cwd: first.folder, name: 'signup', repos: undefined });

    expect(second.folder).toBe(folderOf(workspace, 'signup'));
    expect(second.copies.map((copy) => copy.repoRoot)).toEqual([join(workspace, 'backend'), join(workspace, 'frontend')]);
  });

  it('starts from the repository of a task folder whose first copy is a nested repository', () => {
    const workspace = makeWorkspace('shop', []);
    makeRepo(join(workspace, 'services', 'api'));
    const first = createTask(workspace, { repos: ['services/api'] });
    expect(first.copies.map((copy) => copy.name)).toEqual(['api']);

    const second = createTask(workspace, { cwd: first.folder, name: 'signup', repos: undefined });

    expect(second.copies.map((copy) => copy.repoRoot)).toEqual([join(workspace, 'services', 'api')]);
  });

  it('finds the same folder by task name and by folder name', () => {
    const workspace = makeWorkspace();
    const created = createTaskFolder({ name: 'login', cwd: workspace, repos: ['backend', 'frontend'] });
    expect(created.folder).toBe(join(home, 'Workspace', 'omc-worktrees', 'task', 'shop-login'));

    const byName = removeFrom(workspace, 'login');
    expect(byName.removed).toBe(true);
    expect(byName.folder).toBe(created.folder);

    createTaskFolder({ name: 'login', cwd: workspace, repos: ['backend', 'frontend'] });
    const byFolder = removeFrom(workspace, 'shop-login');
    expect(byFolder.removed).toBe(true);
    expect(byFolder.folder).toBe(created.folder);
  });

  it('creates the copies and warns when origin cannot be reached after an earlier fetch', () => {
    const workspace = makeWorkspace();
    const backend = join(workspace, 'backend');
    const origin = join(root, 'origin.git');
    execFileSync('git', ['clone', '--bare', '-q', backend, origin], { env: GIT_ENV, stdio: 'pipe' });
    git(backend, 'remote', 'add', 'origin', origin);
    git(backend, 'fetch', '-q', 'origin');
    createTask(workspace, { base: 'main' });
    renameSync(origin, `${origin}.moved`);

    const result = createTask(workspace, { name: 'signup', base: 'main' });

    expect(result.copies).toHaveLength(2);
    expect(result.warnings).toContain('backend: fetch failed, using the last fetched main');
  });
});

describe('task folder removal: blockers', () => {
  it('keeps the folder and both copies when only the frontend copy has a change', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, 'frontend', 'notes.txt'), 'work\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('frontend: 1 uncommitted or untracked file');
    expect(existsSync(created.folder)).toBe(true);
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
  });

  it.each(['.omc/plans/login.md', '.omc/notepad.md', 'notes.md'])(
    'keeps the folder when %s holds work only here',
    (file) => {
      const workspace = makeWorkspace();
      const created = createTask(workspace);
      write(join(created.folder, file), 'kept\n');

      const result = removeFrom(workspace, created.folder);

      expect(result.removed).toBe(false);
      expect(result.blockers).toContain(`task folder: ${file} exists only here`);
      expect(existsSync(join(created.folder, file))).toBe(true);
      expect(existsSync(created.folder)).toBe(true);
      expect(existsSync(join(created.folder, 'backend'))).toBe(true);
      expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
    },
  );

  it.each([
    '.omc/state/sessions/s1/prd.json',
    '.omc/state/board/tasks/task-1.json',
    '.omc/state/memory-sync/conflicts/a.md',
    '.omc/state/decision-trail-x.tsv',
  ])('keeps the folder when %s holds work', (file) => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, file), 'kept\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain(`task folder: ${file} exists only here`);
    expect(existsSync(join(created.folder, file))).toBe(true);
    expect(existsSync(created.folder)).toBe(true);
  });

  it('shows five paths and "and more" when .omc/plans holds twenty files', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    for (let index = 1; index <= 20; index++) write(join(created.folder, '.omc', 'plans', `plan-${index}.md`), 'x\n');

    const result = removeFrom(workspace, created.folder);

    const rows = result.blockers.filter((row) => row.startsWith('task folder:'));
    expect(result.removed).toBe(false);
    expect(rows).toHaveLength(6);
    expect(rows[5]).toBe('task folder: and more');
    expect(rows.slice(0, 5).every((row) => row.endsWith(' exists only here'))).toBe(true);
    expect(existsSync(created.folder)).toBe(true);
  });

  it('keeps the folder when a team config names a leader in the folder', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(
      join(created.folder, '.omc', 'state', 'team', 't', 'config.json'),
      JSON.stringify({ leader_cwd: created.folder }),
    );

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('task folder: .omc/state/team/t/config.json exists only here');
    expect(existsSync(created.folder)).toBe(true);
  });

  it('keeps the folder when a project memory file has a manual note', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(
      join(created.folder, '.omc', 'project-memory.json'),
      JSON.stringify({ customNotes: [{ source: 'manual', text: 'x' }] }),
    );

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('task folder: .omc/project-memory.json exists only here');
    expect(existsSync(created.folder)).toBe(true);
  });

  it('keeps the folder when a copy is locked', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    git(join(workspace, 'backend'), 'worktree', 'lock', join(created.folder, 'backend'));

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('backend: locked as a worktree');
    expect(existsSync(created.folder)).toBe(true);
    expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
  });

  it('keeps the folder and the entry when a copy with its own commit lost its directory', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, 'checkout', '-q', '--detach');
    write(join(copy, 'work.txt'), 'only here\n');
    git(copy, 'add', '.');
    git(copy, 'commit', '-q', '-m', 'work');
    rmSync(copy, { recursive: true, force: true });

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers.some((row) => /^frontend: directory is missing and commit [0-9a-f]{7} exists only in this copy$/.test(row))).toBe(true);
    expect(listedWorktrees(join(workspace, 'frontend'))).toContain(copy);
  });
});

describe('task folder removal: clean folders', () => {
  it('removes the folder with an empty team worktrees folder', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    mkdirSync(join(created.folder, '.omc', 'team', 't', 'worktrees'), { recursive: true });

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('removes the folder with state and session files that hold no work', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, '.omc', 'state', 'a.json'), '{}\n');
    write(join(created.folder, '.omc', 'sessions', 's.json'), '{}\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('removes the folder with a project memory file that holds only scan results', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, '.omc', 'project-memory.json'), JSON.stringify({ scanResults: [] }));

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('removes the folder with a local settings file in .claude', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, '.claude', 'settings.local.json'), '{}\n');

    expect(removeFrom(workspace, created.folder).removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('removes the folder with an empty .claude folder', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    mkdirSync(join(created.folder, '.claude'));

    expect(removeFrom(workspace, created.folder).removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });
});

describe('task folder removal: commits, branches and copies removed by hand', () => {
  it('keeps the backend branch with its new commit and deletes the empty frontend branch', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(join(created.folder, 'backend', 'work.txt'), 'work\n');
    git(join(created.folder, 'backend'), 'add', '.');
    git(join(created.folder, 'backend'), 'commit', '-q', '-m', 'work');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.notes).toContain('Kept branch feat/login in backend: it has commits');
    expect(existsSync(created.folder)).toBe(false);
    expect(git(join(workspace, 'backend'), 'show-ref', '--verify', 'refs/heads/feat/login')).not.toBe('');
    expect(() => git(join(workspace, 'frontend'), 'show-ref', '--verify', '--quiet', 'refs/heads/feat/login')).toThrow();
  });

  it('removes the folder when one copy was removed by git earlier but is still in the marker', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    git(join(workspace, 'backend'), 'worktree', 'remove', join(created.folder, 'backend'));

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('removes a copy whose directory was deleted by hand and leaves the other missing copy registered', () => {
    const workspace = makeWorkspace();
    const first = createTask(workspace);
    const second = createTask(workspace, { name: 'signup' });
    rmSync(join(first.folder, 'backend'), { recursive: true, force: true });
    rmSync(join(second.folder, 'backend'), { recursive: true, force: true });

    const result = removeFrom(workspace, first.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(first.folder)).toBe(false);
    expect(listedWorktrees(join(workspace, 'backend'))).toContain(join(second.folder, 'backend'));
  });
});

describe('task folder removal: safety', () => {
  it('refuses to run from inside the folder and changes nothing', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);

    expect(() => removeTaskFolder({ target: created.folder, cwd: created.folder })).toThrow(
      'You are inside this folder. Run the command from another directory.',
    );
    expect(existsSync(created.folder)).toBe(true);
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
  });

  it('warns and keeps the folder when a process works in it', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    processState.cwds = [join(created.folder, 'backend')];

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain(`task folder: a process works in ${join(created.folder, 'backend')}`);
  });

  it('warns when processes cannot be checked and removes the folder anyway', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    processState.complete = false;

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.warnings).toContain(
      'Running processes could not be checked. Close agents working in a copy before you remove it.',
    );
  });
});

describe('task folder creation with origin', () => {
  /** backend's origin is a bare fork and its upstream a bare parent; local paths under root stand for GitHub. */
  function githubLayout(workspace: string): { backend: string; fork: string } {
    const backend = join(workspace, 'backend');
    const fork = join(root, 'fork', 'repo.git');
    const upstream = join(root, 'parent', 'repo.git');
    execFileSync('git', ['clone', '--bare', '-q', backend, fork], { env: GIT_ENV, stdio: 'pipe' });
    execFileSync('git', ['clone', '--bare', '-q', backend, upstream], { env: GIT_ENV, stdio: 'pipe' });
    git(backend, 'remote', 'add', 'origin', fork);
    git(backend, 'remote', 'add', 'upstream', upstream);
    git(backend, 'fetch', '-q', 'origin');
    git(backend, 'fetch', '-q', 'upstream');
    const realParse = providers.parseRemoteUrl;
    vi.spyOn(providers, 'parseRemoteUrl').mockImplementation((url) =>
      realParse(url.startsWith(root) ? `https://github.com/${url.slice(root.length + 1).split('/').slice(-2).join('/')}` : url),
    );
    return { backend, fork };
  }

  it('starts from origin/main without asking for the fork source', () => {
    const workspace = makeWorkspace();
    const { backend } = githubLayout(workspace);

    const result = createTask(workspace, { base: 'origin/main', repos: ['backend'] });

    expect(result.copies[0].baseCommit).toBe(git(backend, 'rev-parse', 'refs/remotes/origin/main'));
    expect(forkState.calls).toBe(0);
  });

  it('starts from origin and warns when the fork source cannot be checked', () => {
    const workspace = makeWorkspace();
    const { backend } = githubLayout(workspace);
    forkState.override = () => ({ unknown: true });

    const result = createTask(workspace, { base: 'main', repos: ['backend'] });

    expect(result.warnings).toContain('backend: could not check whether origin is a fork, starting from origin');
    expect(result.copies[0].baseCommit).toBe(git(backend, 'rev-parse', 'refs/remotes/origin/main'));
    expect(forkState.calls).toBe(1);
  });
});
