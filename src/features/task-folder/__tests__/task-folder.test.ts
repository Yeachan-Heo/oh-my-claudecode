import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as providers from '../../../providers/index.js';
import { getOmcRoot, readWorkspaceMarkerConfig, WORKSPACE_MARKER } from '../../../lib/worktree-paths.js';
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

// Replaces the link removal for one test: the hook returns what was removed and what stays linked, or null for the real function.
const linkState = vi.hoisted(() => ({
  hook: null as null | ((repoRoot: string, path: string) => LinkRemoval | null),
}));
vi.mock('../../../lib/node-modules-link.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/node-modules-link.js')>();
  return {
    ...actual,
    unlinkNodeModules: (repoRoot: string, path: string) => {
      const result = linkState.hook?.(repoRoot, path) ?? null;
      return result === null ? actual.unlinkNodeModules(repoRoot, path) : result;
    },
  };
});

interface LinkRemoval {
  removed: number;
  remaining: string[];
}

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

/** Variables that point git at another repository. A hook may export them, so the helpers and the setup drop them. */
const GIT_REPOSITORY_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'];

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};
for (const name of GIT_REPOSITORY_VARS) delete GIT_ENV[name];

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'task-folder-test-')));
  home = join(root, 'home');
  mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const name of GIT_REPOSITORY_VARS) vi.stubEnv(name, undefined);
  linkState.hook = null;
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

/** A path quoted as the commands of a copy print it on this platform. */
function quotedPath(path: string): string {
  return process.platform === 'win32' ? `"${path}"` : `'${path}'`;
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
    .map((line) => resolve(line.slice('worktree '.length)));
}

/** Whether the git on PATH is `major.minor` or later. */
function gitVersionAtLeast(major: number, minor: number): boolean {
  const match = /git version (\d+)\.(\d+)/.exec(execFileSync('git', ['--version'], { encoding: 'utf8' }));
  if (match === null) return false;
  const have = Number(match[1]);
  const haveMinor = Number(match[2]);
  return have > major || (have === major && haveMinor >= minor);
}

/** git before 2.48 keeps a relative `gitdir` path unresolved in `worktree list`, so the copy is not found there. */
const RELATIVE_GITDIR_GIT = gitVersionAtLeast(2, 48);

function linksLeft(remaining: string[], removed = 0): LinkRemoval {
  return { removed, remaining };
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

  it('starts from the fetched origin default branch when no base is given', () => {
    const workspace = makeWorkspace();
    const backend = join(workspace, 'backend');
    const origin = join(root, 'origin.git');
    execFileSync('git', ['clone', '--bare', '-q', backend, origin], { env: GIT_ENV, stdio: 'pipe' });
    git(backend, 'remote', 'add', 'origin', origin);
    git(backend, 'fetch', '-q', 'origin');
    git(backend, 'remote', 'set-head', 'origin', 'main');
    // origin moves on after the clone; the new copy must start from its current main.
    const pusher = join(root, 'pusher');
    execFileSync('git', ['clone', '-q', origin, pusher], { env: GIT_ENV, stdio: 'pipe' });
    write(join(pusher, 'new.txt'), 'moved\n');
    git(pusher, 'add', '.');
    git(pusher, 'commit', '-q', '-m', 'moved');
    git(pusher, 'push', '-q', 'origin', 'main');
    const moved = git(origin, 'rev-parse', 'main');

    const result = createTask(workspace);

    expect(result.copies[0].baseCommit).toBe(moved);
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
      join(created.folder, '.omc', 'state', 'team', 'beta', 'config.json'),
      JSON.stringify({ leader_cwd: created.folder }),
    );

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('task folder: .omc/state/team/beta/config.json exists only here');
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

  it.each(['--skip-worktree', '--assume-unchanged'])(
    'keeps the folder when a tracked file is hidden from git status by %s',
    (flag) => {
      const workspace = makeWorkspace();
      const created = createTask(workspace);
      const copy = join(created.folder, 'frontend');
      write(join(copy, 'README.md'), 'local edit\n');
      git(copy, 'update-index', flag, 'README.md');

      const result = removeFrom(workspace, created.folder);

      expect(git(copy, 'status', '--porcelain')).toBe('');
      expect(result.removed).toBe(false);
      expect(result.blockers).toContain('frontend: README.md is marked skip-worktree or assume-unchanged');
      expect(readFileSync(join(copy, 'README.md'), 'utf8')).toBe('local edit\n');
      expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    },
  );

  it('keeps every copy when a copy has submodule data in its git directory', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'libsub');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContainEqual(expect.stringMatching(/^frontend: git keeps submodule data in .*; git cannot remove this copy$/));
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    expect(existsSync(copy)).toBe(true);
  });

  it('keeps every copy when a submodule is checked out without git submodule update', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'libsub');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, 'clone', '-q', submodule, 'libsub');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(0);
    expect(result.blockers).toContain(`frontend: submodule ${join(copy, 'libsub')} is checked out; git cannot remove this copy`);
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    expect(existsSync(join(copy, 'libsub', '.git'))).toBe(true);
  });

  it('keeps every copy when a file sits in an uninitialized submodule, which git status does not show', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'my lib');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    write(join(copy, 'my lib', 'notes.ts'), 'notes\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(0);
    expect(result.blockers).toContain(
      `frontend: submodule directory ${join(copy, 'my lib')} is not empty; git would delete its files`,
    );
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    expect(existsSync(join(copy, 'my lib', 'notes.ts'))).toBe(true);
  });

  it('keeps every copy when a submodule path holds U+FFFD, the mark git prints for a name that is not valid UTF-8', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'lib\uFFFD');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(0);
    expect(result.blockers).toContain(`frontend: submodule path in ${copy} is not valid UTF-8; check this copy by hand`);
    expect(existsSync(join(created.folder, 'backend'))).toBe(true);
    expect(existsSync(copy)).toBe(true);
  });

  it('removes a copy whose submodule is not initialized', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'libsub');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);

    const result = removeFrom(workspace, created.folder);

    expect(result.blockers).toEqual([]);
    expect(result.removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('keeps a copy whose submodule was deinitialized but left its modules directory', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'libsub');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    git(copy, 'submodule', 'deinit', '-q', '-f', 'libsub');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toEqual([
      expect.stringMatching(/^frontend: git keeps submodule data in .*; git cannot remove this copy$/),
    ]);
    expect(existsSync(copy)).toBe(true);
  });

  it('counts a change in a checked-out submodule, even when git ignores submodule changes by config', () => {
    const workspace = makeWorkspace();
    const submodule = join(root, 'submodule');
    makeRepo(submodule);
    const frontend = join(workspace, 'frontend');
    git(frontend, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodule, 'libsub');
    git(frontend, 'commit', '-q', '-m', 'add submodule');
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    git(copy, 'config', 'submodule.libsub.ignore', 'all');
    write(join(copy, 'libsub', 'README.md'), 'changed\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('frontend: 1 uncommitted or untracked file');
    expect(existsSync(copy)).toBe(true);
    expect(readFileSync(join(copy, 'libsub', 'README.md'), 'utf8')).toBe('changed\n');
  });

  it('keeps the folder when a copy holds an ignored file that exists only there', () => {
    const workspace = makeWorkspace();
    write(join(workspace, 'backend', '.gitignore'), '.env\n');
    git(join(workspace, 'backend'), 'add', '.gitignore');
    git(join(workspace, 'backend'), 'commit', '-q', '-m', 'ignore env');
    const created = createTask(workspace);
    write(join(created.folder, 'backend', '.env'), 'SECRET=1\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('backend: .env exists only here');
    expect(existsSync(join(created.folder, 'backend', '.env'))).toBe(true);
    expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
  });

  it('keeps the folder when a copy has a commit that no branch holds', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, 'checkout', '-q', '--detach');
    write(join(copy, 'work.txt'), 'work\n');
    git(copy, 'add', '.');
    git(copy, 'commit', '-q', '-m', 'work');
    const sha = git(copy, 'rev-parse', 'HEAD').slice(0, 7);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain(`frontend: commit ${sha} exists only in this copy`);
    expect(existsSync(join(copy, 'work.txt'))).toBe(true);
  });

  it('keeps the folder when a git operation is in progress in a copy', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    write(join(resolve(copy, git(copy, 'rev-parse', '--git-dir')), 'MERGE_HEAD'), 'x\n');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('frontend: operation in progress: MERGE_HEAD');
    expect(existsSync(copy)).toBe(true);
  });

  it('keeps the folder when a cherry-pick of several commits was finished with git commit', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'frontend');
    git(copy, 'checkout', '-q', '-b', 'side');
    write(join(copy, 'README.md'), 'side one\n');
    git(copy, 'commit', '-q', '-am', 'side one');
    write(join(copy, 'README.md'), 'side two\n');
    git(copy, 'commit', '-q', '-am', 'side two');
    git(copy, 'checkout', '-q', 'feat/login');
    write(join(copy, 'README.md'), 'own\n');
    git(copy, 'commit', '-q', '-am', 'own');
    expect(() => git(copy, 'cherry-pick', 'side~1', 'side')).toThrow();
    write(join(copy, 'README.md'), 'resolved\n');
    git(copy, 'commit', '-q', '-am', 'resolved');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('frontend: operation in progress: sequencer');
  });

  it('keeps the folder when a copy contains another worktree', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const nested = join(created.folder, 'frontend', 'nested');
    git(join(workspace, 'frontend'), 'worktree', 'add', '-q', '-b', 'nested', nested);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain(`frontend: contains another worktree: ${nested}`);
    expect(existsSync(nested)).toBe(true);
  });

  it('keeps the folder when a team has its leader in it while the team state lies outside it', () => {
    vi.stubEnv('OMC_STATE_DIR', join(root, 'state'));
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    write(
      join(getOmcRoot(created.folder), 'state', 'team', 'beta', 'config.json'),
      JSON.stringify({ leader_cwd: created.folder }),
    );

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('task folder: team beta has its leader in this folder');
    expect(existsSync(created.folder)).toBe(true);
  });

  it('keeps the folder when a team config in it cannot be read', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    // A temp directory is a sensitive state location: without OMC_STATE_DIR the state would lie in HOME/.omc, outside the folder.
    vi.stubEnv('OMC_STATE_DIR', join(created.folder, 'state'));
    write(join(getOmcRoot(created.folder), 'state', 'team', 'alpha', 'config.json'), '{ broken');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.blockers).toContain('task folder: team alpha config cannot be read');
    expect(existsSync(created.folder)).toBe(true);
  });
});

describe('task folder removal: clean folders', () => {
  it('removes the folder with an empty team worktrees folder', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    mkdirSync(join(created.folder, '.omc', 'team', 'beta', 'worktrees'), { recursive: true });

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

  it('removes the folder and warns about a commit that only the copy reflog holds', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'backend');
    git(copy, 'checkout', '-q', '--detach');
    git(copy, 'commit', '-q', '--allow-empty', '-m', 'detached work');
    const detached = git(copy, 'rev-parse', 'HEAD');
    git(copy, 'checkout', '-q', 'feat/login');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.warnings).toContain(
      `backend: commit ${detached} is only in this copy's reflog; removing the copy drops it. To keep it, run: git -C ${quotedPath(join(workspace, 'backend'))} branch <name> <sha>`,
    );
  });

  it.skipIf(!RELATIVE_GITDIR_GIT)('finds the reflog of a copy whose gitdir file holds a relative path', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'backend');
    git(copy, 'checkout', '-q', '--detach');
    git(copy, 'commit', '-q', '--allow-empty', '-m', 'detached work');
    const detached = git(copy, 'rev-parse', 'HEAD');
    git(copy, 'checkout', '-q', 'feat/login');
    const admin = resolve(copy, git(copy, 'rev-parse', '--git-dir'));
    write(join(admin, 'gitdir'), `${relative(admin, join(copy, '.git'))}\n`);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining(`backend: commit ${detached} is only in this copy's reflog`)]);
  });

  it('lists every commit that only the copy reflog holds, with the command that keeps one', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'backend');
    git(copy, 'checkout', '-q', '--detach');
    git(copy, 'commit', '-q', '--allow-empty', '-m', 'first');
    const first = git(copy, 'rev-parse', 'HEAD');
    git(copy, 'checkout', '-q', '--detach', 'HEAD~1');
    git(copy, 'commit', '-q', '--allow-empty', '-m', 'second');
    const second = git(copy, 'rev-parse', 'HEAD');
    git(copy, 'checkout', '-q', 'feat/login');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.warnings).toHaveLength(1);
    const [warning] = result.warnings;
    expect(warning).toContain(first);
    expect(warning).toContain(second);
    expect(warning).toContain(
      `are only in this copy's reflog; removing the copy drops them. To keep one, run: git -C ${quotedPath(join(workspace, 'backend'))} branch <name> <sha>`,
    );
  });

  it('warns about a commit that only the reflog holds when the copy directory was deleted by hand', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const copy = join(created.folder, 'backend');
    git(copy, 'checkout', '-q', '--detach');
    git(copy, 'commit', '-q', '--allow-empty', '-m', 'detached work');
    const detached = git(copy, 'rev-parse', 'HEAD');
    git(copy, 'checkout', '-q', 'feat/login');
    rmSync(copy, { recursive: true, force: true });

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining(`backend: commit ${detached} is only in this copy's reflog`)]);
  });

  it('keeps a branch that another checkout of the repository has checked out', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    git(join(created.folder, 'frontend'), 'checkout', '-q', '-b', 'other');
    git(join(workspace, 'frontend'), 'checkout', '-q', 'feat/login');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(result.notes).toContain(`Kept branch feat/login in frontend: it is checked out in ${join(workspace, 'frontend')}`);
    expect(git(join(workspace, 'frontend'), 'branch', '--show-current')).toBe('feat/login');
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

  it.skipIf(process.platform === 'win32')('does not run a core.fsmonitor program of the repository while it checks a copy', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    // Set after the copies exist, so only the calls of the removal could run the program.
    const marker = join(root, 'fsmonitor-ran');
    const program = join(root, 'fsmonitor.sh');
    write(program, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(program, 0o755);
    git(join(workspace, 'backend'), 'config', 'core.fsmonitor', program);

    removeFrom(workspace, created.folder);

    expect(existsSync(marker)).toBe(false);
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
      realParse(url.startsWith(root) ? `https://github.com/${url.slice(root.length + 1).split(/[\\/]/).slice(-2).join('/')}` : url),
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

describe('task folder node_modules links', () => {
  /** The backend checkout is installed: its packages sit in an ignored node_modules, as after an install. */
  function installedBackend(workspace: string): void {
    const backend = join(workspace, 'backend');
    write(join(backend, 'package.json'), '{ "name": "backend" }\n');
    write(join(backend, '.gitignore'), 'node_modules/\n');
    git(backend, 'add', '.');
    git(backend, 'commit', '-q', '-m', 'package');
    write(join(backend, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  }

  it('links the packages into the copy, notes it, and removal leaves the packages in place', () => {
    const workspace = makeWorkspace();
    installedBackend(workspace);

    const created = createTask(workspace);

    expect(lstatSync(join(created.folder, 'backend', 'node_modules', 'pkg')).isSymbolicLink()).toBe(true);
    expect(created.notes).toContain(`backend: node_modules linked to ${join(workspace, 'backend')}; do not install there`);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(true);
    expect(existsSync(join(workspace, 'backend', 'node_modules', 'pkg', 'index.js'))).toBe(true);
  });

  it('does not link packages when team.ops.linkNodeModules is false', () => {
    const workspace = makeWorkspace();
    installedBackend(workspace);
    write(join(workspace, '.claude', 'omc.jsonc'), JSON.stringify({ team: { ops: { linkNodeModules: false } } }));

    const created = createTask(workspace);

    expect(existsSync(join(created.folder, 'backend', 'node_modules'))).toBe(false);
    expect(created.notes.some((note) => note.includes('node_modules linked'))).toBe(false);
  });
});

describe('task folder removal: interrupted', () => {
  it('finishes a removal that stopped after the first copy when the same command runs again', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const frontend = join(created.folder, 'frontend');
    linkState.hook = (_repoRoot, path) => (path === frontend ? linksLeft(['node_modules']) : null);

    const stopped = removeFrom(workspace, created.folder);
    expect(stopped.removed).toBe(false);
    expect(stopped.copiesRemoved).toBe(1);
    expect(stopped.blockers).toEqual(['frontend: node_modules links could not be removed: node_modules']);
    expect(existsSync(join(created.folder, 'backend'))).toBe(false);
    expect(readWorkspaceMarkerConfig(created.folder).task?.copies.map((copy) => copy.name)).toEqual(['frontend']);
    expect(existsSync(created.folder)).toBe(true);

    linkState.hook = null;
    expect(removeFrom(workspace, created.folder).removed).toBe(true);
    expect(existsSync(created.folder)).toBe(false);
  });

  it('keeps every copy and reports the blocker when the first copy cannot have its links removed', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const backend = join(created.folder, 'backend');
    linkState.hook = (_repoRoot, path) => (path === backend ? linksLeft(['node_modules']) : null);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(0);
    expect(result.removalStarted).toBe(false);
    expect(result.blockers).toEqual(['backend: node_modules links could not be removed: node_modules']);
    expect(existsSync(backend)).toBe(true);
    expect(readWorkspaceMarkerConfig(created.folder).task?.copies.map((copy) => copy.name)).toEqual(['backend', 'frontend']);
  });

  it('reports that removal started when a node_modules link was removed before the copy stopped', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const backend = join(created.folder, 'backend');
    linkState.hook = (_repoRoot, path) => (path === backend ? linksLeft(['node_modules'], 1) : null);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.removalStarted).toBe(true);
    expect(result.copiesRemoved).toBe(0);
    expect(result.blockers).toEqual(['backend: node_modules links could not be removed: node_modules']);
    expect(existsSync(backend)).toBe(true);
    expect(readWorkspaceMarkerConfig(created.folder).task?.copies.map((copy) => copy.name)).toEqual(['backend', 'frontend']);
  });

  it('returns the blocker of a copy that fails together with the warnings of the copies removed before it', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const backend = join(created.folder, 'backend');
    git(backend, 'checkout', '-q', '--detach');
    git(backend, 'commit', '-q', '--allow-empty', '-m', 'detached work');
    const detached = git(backend, 'rev-parse', 'HEAD');
    git(backend, 'checkout', '-q', 'feat/login');
    const frontend = join(created.folder, 'frontend');
    linkState.hook = (_repoRoot, path) => (path === frontend ? linksLeft(['node_modules']) : null);

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(1);
    expect(result.blockers).toEqual(['frontend: node_modules links could not be removed: node_modules']);
    expect(result.warnings).toEqual([expect.stringContaining(`backend: commit ${detached} is only in this copy's reflog`)]);
    expect(existsSync(backend)).toBe(false);
  });

  it('reports that removal started when the branch of the first copy cannot be deleted', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    // A stale lock on the branch makes git update-ref fail after the first copy is already removed.
    write(join(workspace, 'backend', '.git', 'refs', 'heads', 'feat', 'login.lock'), '');

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.removalStarted).toBe(true);
    expect(result.copiesRemoved).toBe(0);
    expect(result.blockers).toEqual([expect.stringContaining('backend: could not delete branch feat/login')]);
    expect(existsSync(join(created.folder, 'backend'))).toBe(false);
    expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
  });

  it('keeps the folder when a file appears in it during the removal', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const frontend = join(created.folder, 'frontend');
    linkState.hook = (_repoRoot, path) => {
      if (path === frontend) write(join(created.folder, 'late.md'), 'late\n');
      return null;
    };

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(2);
    expect(result.blockers).toContain('task folder: late.md exists only here');
    expect(existsSync(join(created.folder, 'late.md'))).toBe(true);
    expect(existsSync(created.folder)).toBe(true);
  });

  it('stops before a later copy when work appears in it during an earlier removal', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const backend = join(created.folder, 'backend');
    const frontend = join(created.folder, 'frontend');
    linkState.hook = (_repoRoot, path) => {
      if (path === backend) write(join(frontend, 'draft.txt'), 'draft\n');
      return null;
    };

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.copiesRemoved).toBe(1);
    expect(result.blockers).toContain('frontend: 1 uncommitted or untracked file');
    expect(existsSync(backend)).toBe(false);
    expect(existsSync(join(frontend, 'draft.txt'))).toBe(true);
    expect(readWorkspaceMarkerConfig(created.folder).task?.copies.map((copy) => copy.name)).toEqual(['frontend']);
  });

  it('keeps a copy that git cannot remove, with the files written into it', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const frontend = join(created.folder, 'frontend');
    linkState.hook = (_repoRoot, path) => {
      if (path === frontend) write(join(frontend, 'late.txt'), 'late\n');
      return null;
    };

    const result = removeFrom(workspace, created.folder);
    expect(result.removed).toBe(false);
    expect(result.blockers).toEqual([expect.stringContaining('frontend: git worktree remove failed:')]);
    expect(existsSync(join(frontend, 'late.txt'))).toBe(true);
    expect(readWorkspaceMarkerConfig(created.folder).task?.copies.map((copy) => copy.name)).toEqual(['frontend']);
  });

  it('returns the removed copy with its warning when the task marker cannot be written after it', () => {
    const workspace = makeWorkspace();
    const created = createTask(workspace);
    const backend = join(created.folder, 'backend');
    git(backend, 'checkout', '-q', '--detach');
    git(backend, 'commit', '-q', '--allow-empty', '-m', 'detached work');
    const detached = git(backend, 'rev-parse', 'HEAD');
    git(backend, 'checkout', '-q', 'feat/login');
    const marker = join(created.folder, WORKSPACE_MARKER);
    // A folder where the marker file is: the write after the first copy fails, while that copy is removed.
    linkState.hook = (_repoRoot, path) => {
      if (path === backend) {
        rmSync(marker);
        mkdirSync(marker);
      }
      return null;
    };

    const result = removeFrom(workspace, created.folder);

    expect(result.removed).toBe(false);
    expect(result.removalStarted).toBe(true);
    expect(result.copiesRemoved).toBe(1);
    expect(result.blockers).toEqual([expect.stringContaining('backend: the copy is removed, but the task marker could not be written:')]);
    expect(result.warnings).toEqual([expect.stringContaining(`backend: commit ${detached} is only in this copy's reflog`)]);
    expect(existsSync(backend)).toBe(false);
    expect(existsSync(join(created.folder, 'frontend'))).toBe(true);
  });
});
