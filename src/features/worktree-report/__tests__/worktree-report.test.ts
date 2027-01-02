import { execFileSync, execSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOmcRoot, getProjectOmcDir } from '../../../lib/worktree-paths.js';
import { removeTaskFolder } from '../../task-folder/index.js';
import {
  formatWorktreeReport,
  runWorktreeReport,
  WorktreeReportError,
  type WorktreeReportEntry,
  type WorktreeReportResult,
} from '../index.js';

// Makes the ignored-file listing of one copy fail, as git status can when it times out or its output overflows.
const listingFailure = vi.hoisted(() => ({ copy: null as string | null }));
vi.mock('../../../lib/local-only-files.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../lib/local-only-files.js')>();
  return {
    ...actual,
    localOnlyFiles: (copy: string, main: string) => {
      if (copy === listingFailure.copy) throw new Error('git status failed');
      return actual.localOnlyFiles(copy, main);
    },
  };
});

// Records the arguments of each spawnSync call, so a test can see which copies git ran in.
const spawned = vi.hoisted(() => ({ argv: [] as string[][] }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (...args: Parameters<typeof actual.spawnSync>) => {
      const argv = args[1];
      if (Array.isArray(argv)) spawned.argv.push(argv.map(String));
      return actual.spawnSync(...args);
    },
  };
});

// Replaces the process list: verdicts and `processCheck` must not depend on the processes running on this machine.
const processState = vi.hoisted(() => ({ cwds: [] as string[], complete: true }));
vi.mock('../../../lib/process-cwd.js', () => ({
  processCwds: () => ({ cwds: [...processState.cwds], complete: processState.complete }),
}));

const DAY_MS = 86_400_000;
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

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'worktree-report-test-')));
  processState.cwds = [];
  processState.complete = true;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, stdio: 'pipe' }).trim();
}

/** Puts a git first on PATH that rejects `patch-id --verbatim`, as a git older than the flag does. Returns the undo. */
function useGitWithoutVerbatimPatchId(): () => void {
  const real = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, 'git')).find((file) => existsSync(file));
  if (real === undefined) throw new Error('no git on PATH');
  const bin = join(root, 'old-git-bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\ncase "$*" in\n  *patch-id*--verbatim*) echo 'error: unknown option verbatim' >&2; exit 129 ;;\nesac\nexec '${real}' "$@"\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH ?? '';
  process.env.PATH = `${bin}${delimiter}${path}`;
  return () => {
    process.env.PATH = path;
  };
}

/** A path quoted the way the report writes its commands on this platform. */
function quoted(value: string): string {
  return process.platform === 'win32' ? `"${value}"` : `'${value}'`;
}

function write(path: string, content: string): void {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, content);
}

/** A repository on `main` with one commit; `.gitignore` is the given text. */
function makeRepo(name: string, ignore = '.env\ndist/\n.omc/\n'): string {
  const repo = join(root, name);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  write(join(repo, '.gitignore'), ignore);
  write(join(repo, 'README.md'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'base');
  return repo;
}

/** A copy checked out at `main` (or another commit-ish) with a detached HEAD. */
function detachedCopy(repo: string, name: string, from = 'main'): string {
  const copy = join(root, name);
  git(repo, 'worktree', 'add', '-q', '--detach', copy, from);
  return copy;
}

/** A copy on a new branch. */
function branchCopy(repo: string, name: string, branch: string, from = 'main'): string {
  const copy = join(root, name);
  git(repo, 'worktree', 'add', '-q', '-b', branch, copy, from);
  return copy;
}

function commitIn(copy: string, file: string, content: string, message: string): void {
  write(join(copy, file), content);
  git(copy, 'add', file);
  git(copy, 'commit', '-q', '-m', message);
}

/** Makes the copy look unused for 30 days: its HEAD log and index are older than the idle window. */
function ageCopy(copy: string): void {
  const gitDir = resolve(copy, git(copy, 'rev-parse', '--git-dir'));
  const old = new Date(Date.now() - 30 * DAY_MS);
  const headLog = join(gitDir, 'logs', 'HEAD');
  if (!existsSync(headLog)) write(headLog, '');
  for (const file of [headLog, join(gitDir, 'index')]) utimesSync(file, old, old);
}

function report(repo: string, idleDays?: number): WorktreeReportResult {
  return runWorktreeReport({ repos: [repo], cwd: root, idleDays });
}

function entryAt(result: WorktreeReportResult, path: string): WorktreeReportEntry {
  const entry = result.report.entries.find((candidate) => candidate.path === path);
  if (entry === undefined) throw new Error(`no entry for ${path}`);
  return entry;
}

/** Orders `[path, verdict, reason]` rows by path, so a test does not depend on the order git lists copies in. */
function byPath(a: readonly string[], b: readonly string[]): number {
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
}

function listedWorktrees(repo: string): string[] {
  return git(repo, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
}

/** Names, sizes and mtimes of every file under `dir`, plus the branches and worktrees of `repo`: equal before and after a read-only run. */
function snapshot(dir: string, repo: string): string {
  const files: string[] = [];
  const pending = [dir];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      const stat = lstatSync(path);
      if (stat.isDirectory()) pending.push(path);
      else files.push(`${path} ${stat.size} ${stat.mtimeMs}`);
    }
  }
  files.sort();
  const branches = git(repo, 'for-each-ref', '--format=%(refname) %(objectname)');
  return JSON.stringify({ files, branches, worktrees: listedWorktrees(repo) });
}

describe('worktree report verdicts', () => {
  it('gives each copy the first reason its rules match, and removes nothing', () => {
    const repo = makeRepo('app');
    const merged = detachedCopy(repo, 'merged');
    const dirty = detachedCopy(repo, 'dirty');
    write(join(dirty, 'draft.txt'), 'draft\n');
    const locked = detachedCopy(repo, 'locked');
    git(repo, 'worktree', 'lock', '--reason', 'kept by test', locked);
    const notMerged = branchCopy(repo, 'not-merged', 'feat/x');
    commitIn(notMerged, 'feature.txt', 'feature\n', 'feature');
    const onlyCopy = detachedCopy(repo, 'only-copy');
    commitIn(onlyCopy, 'own.txt', 'own\n', 'own work');
    const fresh = branchCopy(repo, 'fresh', 'fresh');
    const local = detachedCopy(repo, 'local');
    write(join(local, '.env'), 'TOKEN=1\n');
    for (const copy of [merged, dirty, locked, notMerged, onlyCopy, local]) ageCopy(copy);

    const result = report(repo);
    const reasons = result.report.entries.map((entry) => [entry.path, entry.verdict, entry.reason]);
    const expected = [
      [merged, 'removable', 'merged'],
      [dirty, 'keep', 'dirty'],
      [locked, 'keep', 'locked'],
      [notMerged, 'keep', 'not_merged'],
      [onlyCopy, 'keep', 'only_copy_commits'],
      [fresh, 'keep', 'recent'],
      [local, 'keep', 'local_files'],
    ];
    expect(reasons.sort(byPath)).toEqual(expected.sort(byPath));
    expect(entryAt(result, dirty).detail).toBe('1 uncommitted or untracked file');
    expect(entryAt(result, locked).detail).toBe('locked: kept by test');
    expect(entryAt(result, notMerged).detail).toContain('commits stay on branch feat/x');
    expect(entryAt(result, local).detail).toContain('.env');
    for (const entry of result.report.entries) expect(typeof entry.sizeBytes).toBe('number');
    expect(entryAt(result, merged).commands).toEqual([`git -C ${quoted(repo)} worktree remove ${quoted(merged)}`]);
    expect(result.report.processCheck).toBe('done');
    expect(result.report.schemaVersion).toBe(1);
    expect(existsSync(merged)).toBe(true);
    expect(listedWorktrees(repo)).toContain(merged);
  });

  it('never prints the value of a local file', () => {
    const repo = makeRepo('app');
    const local = detachedCopy(repo, 'local');
    write(join(local, '.env'), 'TOKEN=secret-value\n');
    ageCopy(local);
    const text = formatWorktreeReport(report(repo));
    expect(text).toContain('.env');
    expect(text).not.toContain('secret-value');
  });

  it('treats a .env equal to the main one as merged, and ignores ignored build output', () => {
    const repo = makeRepo('app');
    write(join(repo, '.env'), 'TOKEN=abc\n');
    const copy = detachedCopy(repo, 'same-env');
    write(join(copy, '.env'), 'TOKEN=abc\n');
    write(join(copy, 'packages', 'a', 'dist', 'out.js'), 'built\n');
    ageCopy(copy);
    const result = report(repo);
    expect(entryAt(result, copy).reason).toBe('merged');
    expect(formatWorktreeReport(result)).not.toContain('TOKEN=abc');
  });

  it('counts two commits squashed into one base commit as merged', () => {
    const repo = makeRepo('app');
    const feature = branchCopy(repo, 'squash', 'feat/two');
    commitIn(feature, 'a.txt', 'one\n', 'first');
    commitIn(feature, 'a.txt', 'one\ntwo\n', 'second');
    ageCopy(feature);
    git(repo, 'merge', '--squash', 'feat/two');
    git(repo, 'commit', '-q', '-m', 'squash feat/two');
    const result = report(repo);
    expect(entryAt(result, feature).reason).toBe('merged');
    expect(entryAt(result, feature).verdict).toBe('removable');
  });

  it.skipIf(process.platform === 'win32')('says a copy rebased onto the base cannot be checked when git has no patch-id --verbatim', () => {
    const repo = makeRepo('app');
    const copy = branchCopy(repo, 'rebased', 'feat/rebased');
    commitIn(copy, 'a.txt', 'one\n', 'change');
    ageCopy(copy);
    // The base gets the same change as its own commit, as a rebase or a squash merge leaves it.
    commitIn(repo, 'a.txt', 'one\n', 'same change on base');
    expect(entryAt(report(repo), copy).reason).toBe('merged');

    const restore = useGitWithoutVerbatimPatchId();
    try {
      const entry = entryAt(report(repo), copy);
      expect(entry.verdict).toBe('keep');
      expect(entry.reason).toBe('merge_unchecked');
      expect(entry.detail).toContain('cannot be checked');
    } finally {
      restore();
    }
  });

  it('counts a rebased copy as merged when the repository abbreviates commit ids in git log', () => {
    const repo = makeRepo('app');
    const copy = branchCopy(repo, 'rebased-abbrev', 'feat/rebased-abbrev');
    commitIn(copy, 'a.txt', 'one\n', 'first');
    commitIn(copy, 'b.txt', 'two\n', 'second');
    ageCopy(copy);
    commitIn(repo, 'a.txt', 'one\n', 'first on base');
    commitIn(repo, 'b.txt', 'two\n', 'second on base');
    git(repo, 'config', 'log.abbrevCommit', 'true');

    expect(entryAt(report(repo), copy).reason).toBe('merged');
  });

  it('does not count a commit as merged when the base has the same change with other indentation', () => {
    const repo = makeRepo('app');
    const copy = detachedCopy(repo, 'indent');
    commitIn(copy, 'indent.txt', '    value\n', 'four spaces');
    commitIn(repo, 'indent.txt', '\tvalue\n', 'tab on main');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('only_copy_commits');
  });

  it('reports a fresh copy with no commits as recent, and with idleDays 0 as merged', () => {
    const repo = makeRepo('app');
    const fresh = branchCopy(repo, 'fresh', 'fresh');
    expect(entryAt(report(repo), fresh).reason).toBe('recent');
    expect(entryAt(report(repo, 0), fresh).reason).toBe('merged');
  });

  it('reports a repository without a base branch as no_base', () => {
    const repo = makeRepo('app');
    git(repo, 'branch', '-m', 'main', 'trunk');
    const copy = detachedCopy(repo, 'no-base', 'trunk');
    ageCopy(copy);
    const result = report(repo);
    expect(entryAt(result, copy).reason).toBe('no_base');
    expect(result.repos).toEqual([{ repo, base: null }]);
  });
});

describe('worktree report removal and nesting', () => {
  it.skipIf(process.platform === 'win32')('removes a merged copy and keeps the packages behind its node_modules link', () => {
    const repo = makeRepo('app', 'node_modules/\n');
    write(join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    const copy = detachedCopy(repo, 'linked');
    symlinkSync(join(repo, 'node_modules'), join(copy, 'node_modules'), 'dir');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('removable');
    expect(entry.commands[0]).toBe(`rm '${join(copy, 'node_modules')}'`);
    for (const command of entry.commands) execSync(command, { env: GIT_ENV, stdio: 'pipe' });

    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(repo, 'node_modules', 'pkg', 'index.js'))).toBe(true);
    expect(listedWorktrees(repo)).not.toContain(copy);
  });

  it('reports a missing copy as removable only when its commits are reachable from a ref', () => {
    const repo = makeRepo('app');
    const gone = detachedCopy(repo, 'gone-merged');
    const goneOwn = detachedCopy(repo, 'gone-own');
    commitIn(goneOwn, 'own.txt', 'own\n', 'own work');
    rmSync(gone, { recursive: true, force: true });
    rmSync(goneOwn, { recursive: true, force: true });

    const result = report(repo);
    expect(entryAt(result, gone).reason).toBe('missing');
    expect(entryAt(result, gone).verdict).toBe('removable');
    expect(entryAt(result, goneOwn).reason).toBe('only_copy_commits');
    expect(entryAt(result, goneOwn).verdict).toBe('keep');

    for (const command of entryAt(result, gone).commands) execSync(command, { env: GIT_ENV, stdio: 'pipe' });
    expect(listedWorktrees(repo)).not.toContain(gone);
    expect(listedWorktrees(repo)).toContain(goneOwn);
  });

  it('keeps a copy that contains another copy, and keeps the inner copy as well', () => {
    const repo = makeRepo('app');
    const outer = detachedCopy(repo, 'outer');
    ageCopy(outer);
    const inner = join(outer, '.omc', 'team', 't', 'worktrees', 'w');
    mkdirSync(resolve(inner, '..'), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', 'inner', inner, 'main');
    write(join(inner, 'draft.txt'), 'draft\n');

    const result = report(repo);
    const outerEntry = entryAt(result, outer);
    expect(outerEntry.verdict).toBe('keep');
    expect(outerEntry.reason).toBe('contains_worktree');
    expect(outerEntry.detail).toContain(inner);
    expect(entryAt(result, inner).verdict).toBe('keep');
  });

  it('keeps a copy of an active-looking team and names the config state', () => {
    const repo = makeRepo('app');
    const worker = join(repo, '.omc', 'team', 't', 'worktrees', 'w');
    git(repo, 'worktree', 'add', '-q', '--detach', worker, 'main');
    write(join(repo, '.omc', 'state', 'team', 't', 'worktrees.json'), '{}\n');

    const gone = entryAt(report(repo), worker);
    expect(gone.reason).toBe('team_active');
    expect(gone.detail).toContain('whose config is gone');
    expect(gone.detail).not.toContain('omc team shutdown');

    write(join(repo, '.omc', 'state', 'team', 't', 'config.json'), '{}\n');
    const live = entryAt(report(repo), worker);
    expect(live.reason).toBe('team_active');
    expect(live.detail).toContain('omc team shutdown t');
  });
});

describe('worktree report ignored .omc files', () => {
  it('does not block on bare state files, but names untracked plans and session state', () => {
    const repo = makeRepo('app');
    const bare = detachedCopy(repo, 'bare-state');
    write(join(bare, '.omc', 'state', 'a.json'), '{}\n');
    write(join(bare, '.omc', 'sessions', 's.json'), '{}\n');
    ageCopy(bare);
    const plans = detachedCopy(repo, 'plans');
    write(join(plans, '.omc', 'plans', 'x.md'), '# plan\n');
    ageCopy(plans);
    const prd = detachedCopy(repo, 'prd');
    write(join(prd, '.omc', 'state', 'sessions', 's1', 'prd.json'), '{}\n');
    ageCopy(prd);

    const result = report(repo);
    expect(entryAt(result, bare).reason).toBe('merged');
    expect(entryAt(result, plans).reason).toBe('local_files');
    expect(entryAt(result, plans).detail).toContain('.omc/plans/x.md');
    expect(entryAt(result, prd).reason).toBe('local_files');
    expect(entryAt(result, prd).detail).toContain('.omc/state/sessions/s1/prd.json');
  });

  it('names a plan although ten ignored logs sort before it in .omc', () => {
    const repo = makeRepo('app');
    const copy = detachedCopy(repo, 'logs-first');
    for (let index = 1; index <= 10; index++) write(join(copy, '.omc', 'a', `${index}.log`), 'log\n');
    write(join(copy, '.omc', 'plans', 'x.md'), '# plan\n');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.reason).toBe('local_files');
    expect(entry.detail).toContain('.omc/plans/x.md');
  });

  it('reports only the untracked file when the other .omc files are tracked with git add -f', () => {
    const repo = makeRepo('app');
    for (let index = 1; index <= 10; index++) write(join(repo, '.omc', 'a', `${index}.md`), `${index}\n`);
    git(repo, 'add', '-f', '.omc');
    git(repo, 'commit', '-q', '-m', 'tracked notes');
    const copy = detachedCopy(repo, 'tracked-omc');
    write(join(copy, '.omc', 'plans', 'x.md'), '# plan\n');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.reason).toBe('local_files');
    expect(entry.detail).toContain('.omc/plans/x.md');
    expect(entry.detail).not.toContain('.omc/a/');
  });
});

describe('worktree report safety', () => {
  it('keeps a copy in which a running process works', () => {
    const repo = makeRepo('app');
    const copy = detachedCopy(repo, 'busy');
    ageCopy(copy);
    processState.cwds = [copy];

    const result = report(repo);
    expect(entryAt(result, copy).reason).toBe('in_use');
    expect(result.report.processCheck).toBe('done');
  });

  it('keeps a copy in which a process works when the process list is incomplete, and marks the check unavailable', () => {
    const repo = makeRepo('app');
    const busy = detachedCopy(repo, 'busy');
    ageCopy(busy);
    processState.cwds = [busy];
    processState.complete = false;

    const result = report(repo);
    expect(entryAt(result, busy).reason).toBe('in_use');
    expect(result.report.processCheck).toBe('unavailable');
  });

  it.skipIf(process.platform === 'win32')('does not run a core.fsmonitor program of the repository while it checks a submodule', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libsub');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const copy = detachedCopy(repo, 'fsmonitor');
    ageCopy(copy);
    // Set after the copy exists, so only the report's own git calls could run the program.
    const marker = join(root, 'fsmonitor-ran');
    const program = join(root, 'fsmonitor.sh');
    writeFileSync(program, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(program, 0o755);
    git(repo, 'config', 'core.fsmonitor', program);

    report(repo);

    expect(existsSync(marker)).toBe(false);
  });

  it('keeps a copy whose submodule is checked out', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libsub');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const copy = detachedCopy(repo, 'checked-out');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('submodules');
  });

  it('keeps a copy with an unsaved change in a checked-out submodule, even when git ignores submodule changes by config', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libsub');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    git(repo, 'config', 'diff.ignoreSubmodules', 'all');
    const copy = detachedCopy(repo, 'submodule-edit');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    write(join(copy, 'libsub', 'README.md'), 'unsaved\n');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('dirty');
    expect(entry.detail).toBe('1 uncommitted or untracked file');
  });

  it('keeps a copy whose submodule was deinitialized but left its modules directory', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libsub');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const copy = detachedCopy(repo, 'deinitialized');
    git(copy, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '-q');
    git(copy, 'submodule', 'deinit', '-q', '-f', 'libsub');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('submodules');
  });

  it('lets a copy with an uninitialized submodule be removed', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'libsub');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const copy = detachedCopy(repo, 'uninitialized');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('removable');
    expect(entry.reason).toBe('merged');
    expect(entry.commands).toEqual([`git -C ${quoted(repo)} worktree remove ${quoted(copy)}`]);
  });

  it('keeps a copy with a file in an uninitialized submodule, which git status does not show, and leaves the file', () => {
    const sub = makeRepo('lib');
    const repo = makeRepo('app');
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'my lib');
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const copy = detachedCopy(repo, 'filled-submodule');
    write(join(copy, 'my lib', 'notes.ts'), 'notes\n');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('submodules');
    expect(entry.detail).toContain(join(copy, 'my lib'));
    expect(existsSync(join(copy, 'my lib', 'notes.ts'))).toBe(true);
  });

  it('keeps a copy whose several-commit cherry-pick is left with its sequencer directory', () => {
    const repo = makeRepo('app');
    const copy = detachedCopy(repo, 'sequencer');
    mkdirSync(join(resolve(copy, git(copy, 'rev-parse', '--git-dir')), 'sequencer'));
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('operation_in_progress');
    expect(entry.detail).toBe('operation in progress: sequencer');
  });

  it('keeps a copy with a change to a skip-worktree file, which git status does not show', () => {
    const repo = makeRepo('app');
    write(join(repo, 'sparse.txt'), 'sparse\n');
    git(repo, 'add', 'sparse.txt');
    git(repo, 'commit', '-q', '-m', 'sparse file');
    const copy = detachedCopy(repo, 'skip-worktree');
    git(copy, 'update-index', '--skip-worktree', 'README.md', 'sparse.txt');
    write(join(copy, 'README.md'), 'changed\n');
    rmSync(join(copy, 'sparse.txt'));
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('dirty');
    expect(entry.detail).toContain('README.md');
    expect(entry.detail).not.toContain('sparse.txt');
  });

  it('keeps a copy with a change to an assume-unchanged file, which git status does not show', () => {
    const repo = makeRepo('app');
    const copy = detachedCopy(repo, 'assume-unchanged');
    git(copy, 'update-index', '--assume-unchanged', 'README.md');
    write(join(copy, 'README.md'), 'changed\n');
    ageCopy(copy);

    const entry = entryAt(report(repo), copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('dirty');
    expect(entry.detail).toContain('README.md');
  });

  it('leaves files, branches and worktrees unchanged', () => {
    const repo = makeRepo('app');
    const merged = detachedCopy(repo, 'merged');
    ageCopy(merged);
    const dirty = detachedCopy(repo, 'dirty');
    write(join(dirty, 'draft.txt'), 'draft\n');
    const before = snapshot(root, repo);
    report(repo);
    expect(snapshot(root, repo)).toBe(before);
  });

  it('gives a copy whose ignored-file listing fails the unreadable verdict and judges the other copies', () => {
    const repo = makeRepo('app');
    const broken = detachedCopy(repo, 'broken');
    const fine = detachedCopy(repo, 'fine');
    ageCopy(broken);
    ageCopy(fine);

    listingFailure.copy = broken;
    try {
      const result = report(repo);
      expect(entryAt(result, broken).verdict).toBe('keep');
      expect(entryAt(result, broken).reason).toBe('unreadable');
      expect(entryAt(result, fine).verdict).toBe('removable');
      expect(entryAt(result, fine).reason).toBe('merged');
    } finally {
      listingFailure.copy = null;
    }
  });

  it('throws a usage error for a --repo that is not a directory', () => {
    expect(() => runWorktreeReport({ repos: [join(root, 'missing')], cwd: root })).toThrow(WorktreeReportError);
  });
});

/**
 * A task folder with one detached copy per repository and a `.omc-workspace` marker that lists them, as `omc worktree create`
 * writes it. Returns the folder and the copies in the order of `repos`.
 */
function taskFolder(name: string, repos: string[]): { folder: string; copies: string[] } {
  const folder = join(root, 'tasks', name);
  mkdirSync(folder, { recursive: true });
  const copies = repos.map((repo) => {
    const copy = join(folder, basename(repo));
    git(repo, 'worktree', 'add', '-q', '--detach', copy, 'main');
    ageCopy(copy);
    return copy;
  });
  const task = {
    schemaVersion: 1,
    name,
    workspaceRoot: root,
    createdAt: '2026-12-01T00:00:00.000Z',
    copies: repos.map((repo, index) => ({
      name: basename(repo),
      repoRoot: repo,
      path: copies[index],
      branch: null,
      baseCommit: git(repo, 'rev-parse', 'main'),
    })),
  };
  write(join(folder, '.omc-workspace'), `${JSON.stringify({ id: name, task })}\n`);
  return { folder, copies };
}

describe('worktree report task folders', () => {
  it('gives a clean, merged task folder one command for all its copies, and that command removes the folder', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    const [first, second] = task.copies.map((copy) => entryAt(result, copy));
    expect(first.verdict).toBe('removable');
    expect(second.verdict).toBe('removable');
    expect(first.groupFolder).toBe(task.folder);
    expect(first.commands).toEqual([`omc worktree remove ${quoted(task.folder)}`]);
    expect(second.commands).toEqual(first.commands);
    expect(formatWorktreeReport(result).split('\n').filter((line) => line.includes('omc worktree remove'))).toHaveLength(1);

    expect(removeTaskFolder({ target: task.folder, cwd: root }).removed).toBe(true);
    expect(existsSync(task.folder)).toBe(false);
  });

  it('keeps a clean copy when another copy of its task folder is changed, even if that copy is in another repository', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    write(join(task.copies[0], 'draft.txt'), 'draft\n');

    const result = runWorktreeReport({ repos: [backend], cwd: root });
    expect(result.report.entries.map((entry) => entry.path)).toEqual([task.copies[1]]);
    const entry = entryAt(result, task.copies[1]);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder must stay: frontend');
    expect(entry.commands).toEqual([]);
    expect(entry.groupFolder).toBe(task.folder);
  });

  it('keeps both copies when one of them is changed', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    write(join(task.copies[0], 'draft.txt'), 'draft\n');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    expect(entryAt(result, task.copies[0]).reason).toBe('dirty');
    expect(entryAt(result, task.copies[1]).verdict).toBe('keep');
    expect(entryAt(result, task.copies[1]).reason).toBe('grouped');
    expect(formatWorktreeReport(result)).not.toContain('omc worktree remove');
  });

  it('keeps both copies when the task folder holds a file that removing it would lose', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    write(join(task.folder, '.omc', 'plans', 'x.md'), '# plan\n');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    for (const copy of task.copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('grouped');
      expect(entryAt(result, copy).detail).toBe('task folder: .omc/plans/x.md exists only here');
    }
  });

  it('keeps both copies as unreadable when the task marker is damaged', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    write(join(task.folder, '.omc-workspace'), '{"id": ');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    for (const copy of task.copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('unreadable');
    }
  });

  it('keeps a copy when a copy of its task folder sits in a repository that cannot be read', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    rmSync(frontend, { recursive: true, force: true });

    const result = runWorktreeReport({ repos: [backend], cwd: root });
    const entry = entryAt(result, task.copies[1]);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder could not be checked: frontend');
  });

  it('keeps the other copies when git no longer lists a copy of the task folder that is still on disk', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    const adminDir = resolve(task.copies[0], git(task.copies[0], 'rev-parse', '--git-dir'));
    rmSync(adminDir, { recursive: true, force: true });

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    expect(result.report.entries.map((entry) => entry.path)).toEqual([task.copies[1]]);
    const entry = entryAt(result, task.copies[1]);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder could not be checked: frontend');
    expect(entry.commands).toEqual([]);
    expect(formatWorktreeReport(result)).not.toContain('omc worktree remove');
    expect(existsSync(task.copies[0])).toBe(true);
  });

  it('lets the other copies go when the copy that git no longer lists is gone from disk', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    const adminDir = resolve(task.copies[0], git(task.copies[0], 'rev-parse', '--git-dir'));
    rmSync(adminDir, { recursive: true, force: true });
    rmSync(task.copies[0], { recursive: true, force: true });

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    const entry = entryAt(result, task.copies[1]);
    expect(entry.verdict).toBe('removable');
    expect(entry.commands).toEqual([`omc worktree remove ${quoted(task.folder)}`]);
  });

  it('keeps clean copies as in_use when a process works in their task folder, not in either copy', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    processState.cwds = [task.folder];

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    for (const copy of task.copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('in_use');
      expect(entryAt(result, copy).detail).toBe('a running process works in this task folder');
    }
  });

  it('keeps clean copies as current when the report runs from their task folder', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: task.folder });
    for (const copy of task.copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('current');
      expect(entryAt(result, copy).detail).toBe('the current directory is inside this task folder');
    }
  });

  it('does not run git in a copy of another repository that no chosen task folder needs', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const task = taskFolder('login', [frontend, backend]);
    const extra = detachedCopy(backend, 'extra');
    ageCopy(extra);
    spawned.argv = [];

    const result = runWorktreeReport({ repos: [frontend], cwd: root });
    expect(result.report.entries.map((entry) => entry.path)).toEqual([task.copies[0]]);
    expect(entryAt(result, task.copies[0]).verdict).toBe('removable');
    expect(spawned.argv.filter((argv) => argv.includes(extra))).toEqual([]);
  });
});

describe('worktree report team worker folders', () => {
  // A workspace marker counts only outside the temp directory (isSensitiveStateLocation), so this workspace lives in the
  // home directory of the run, as the multi-repository team tests do.
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    root = realpathSync.native(mkdtempSync(join(homedir(), 'worktree-report-workers-')));
    write(join(root, '.omc-workspace'), '{}\n');
  });

  const workerFolder = (): string => join(root, '.omc', 'team', 't1', 'worktrees', 'worker-1');

  function writeTeamRecord(content: string): void {
    write(join(root, '.omc', 'state', 'team', 't1', 'worktrees.json'), content);
  }

  /** A copy of `repo` in the worker folder, on the main commit and made to look unused. */
  function workerCopy(repo: string): string {
    const copy = join(workerFolder(), basename(repo));
    mkdirSync(workerFolder(), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '--detach', copy, 'main');
    ageCopy(copy);
    return copy;
  }

  it('keeps both copies as in_use when a process works in the worker folder, not in either copy', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    processState.cwds = [workerFolder()];

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root, idleDays: 0 });
    for (const copy of copies) {
      const entry = entryAt(result, copy);
      expect(entry.verdict).toBe('keep');
      expect(entry.reason).toBe('in_use');
      expect(entry.detail).toBe('a running process works in this worker folder');
      expect(entry.groupFolder).toBe(workerFolder());
    }
  });

  it('keeps both copies as team_active when the team record is an empty list and no process works in them', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    writeTeamRecord('[]\n');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    for (const copy of copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('team_active');
    }
  });

  it('keeps the other copies of the worker folder when one of them has a change, even from another repository', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    write(join(copies[0], 'draft.txt'), 'draft\n');

    const result = runWorktreeReport({ repos: [backend], cwd: root });
    expect(result.report.entries.map((entry) => entry.path)).toEqual([copies[1]]);
    const entry = entryAt(result, copies[1]);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder must stay: frontend');
    expect(entry.commands).toEqual([]);
    expect(entry.groupFolder).toBe(workerFolder());
  });

  it('keeps a copy with no directory when another copy of its worker folder must stay', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    rmSync(copies[1], { recursive: true, force: true });
    write(join(copies[0], 'draft.txt'), 'draft\n');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    const entry = entryAt(result, copies[1]);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder must stay: frontend');
    expect(entry.groupFolder).toBe(workerFolder());
  });

  it('gives each clean, merged copy its own git command, and no task folder command', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    write(join(workerFolder(), 'notes.md'), 'notes\n');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    expect(entryAt(result, copies[0]).verdict).toBe('removable');
    expect(entryAt(result, copies[0]).commands).toEqual([
      `git -C ${quoted(frontend)} worktree remove ${quoted(copies[0])}`,
    ]);
    expect(entryAt(result, copies[1]).verdict).toBe('removable');
    expect(entryAt(result, copies[1]).commands).toEqual([
      `git -C ${quoted(backend)} worktree remove ${quoted(copies[1])}`,
    ]);
    expect(formatWorktreeReport(result)).not.toContain('omc worktree remove');
  });

  it('keeps both copies as unreadable when the team record does not parse', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copies = [workerCopy(frontend), workerCopy(backend)];
    writeTeamRecord('{"members": ');

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root });
    for (const copy of copies) {
      expect(entryAt(result, copy).verdict).toBe('keep');
      expect(entryAt(result, copy).reason).toBe('unreadable');
    }
  });
});

describe('worktree report workspace state', () => {
  // A workspace marker counts only outside the temp directory (isSensitiveStateLocation), so the home directory of this run
  // is a fresh folder in the real home directory, and HOME and USERPROFILE point at it.
  let home: string;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(homedir(), 'worktree-report-home-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OMC_HOME', '');
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '');
    rmSync(root, { recursive: true, force: true });
    root = join(home, 'projects', 'ws');
    write(join(root, '.omc-workspace'), '{}\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  /** A copy of `repo` in worker-1 of the team state under `omc`, on the main commit and made to look unused. */
  function workerCopy(omc: string, repo: string): string {
    const folder = join(omc, 'team', 't1', 'worktrees', 'worker-1');
    const copy = join(folder, basename(repo));
    mkdirSync(folder, { recursive: true });
    git(repo, 'worktree', 'add', '-q', '--detach', copy, 'main');
    ageCopy(copy);
    return copy;
  }

  it('does not stop when the home directory is the filesystem root, and still reports the copies', () => {
    const repo = makeRepo('app');
    const merged = detachedCopy(repo, 'merged');
    ageCopy(merged);
    vi.stubEnv('HOME', '/');
    vi.stubEnv('USERPROFILE', '/');

    expect(entryAt(report(repo), merged).verdict).toBe('removable');
  });

  it('gives no warning about the legacy ~/.omc when OMC_STATE_DIR is set', () => {
    const repo = makeRepo('app');
    vi.stubEnv('OMC_STATE_DIR', join(home, 'state'));
    const legacy = getProjectOmcDir(home);
    mkdirSync(legacy);
    // The centralized state dir of the home directory exists too: the pair is what triggers the notice.
    mkdirSync(getOmcRoot(home), { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      report(repo);
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages.filter((message) => message.includes(legacy))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the copies of a team whose state is under the home directory, though the workspace has its own root', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    // A team started outside any workspace marker keeps its state under the home directory's root.
    const omc = getOmcRoot(home);
    write(join(omc, 'state', 'team', 't1', 'config.json'), '{}\n');
    const copies = [workerCopy(omc, frontend), workerCopy(omc, backend)];
    expect(getOmcRoot(root)).not.toBe(omc);

    const result = runWorktreeReport({ repos: [frontend, backend], cwd: root, idleDays: 0 });
    for (const copy of copies) {
      const entry = entryAt(result, copy);
      expect(entry.verdict).toBe('keep');
      expect(entry.reason).toBe('team_active');
      expect(entry.detail).toBe('belongs to team t1; use: omc team shutdown t1');
    }
  });

  it('keeps a worker folder copy whose repository name starts with a dot when that copy has a change', () => {
    const backend = makeRepo('backend');
    const dotted = makeRepo('.github');
    const omc = getOmcRoot(root);
    const copy = workerCopy(omc, backend);
    const dottedCopy = workerCopy(omc, dotted);
    write(join(dottedCopy, 'draft.txt'), 'draft\n');

    const result = runWorktreeReport({ repos: [backend], cwd: root, idleDays: 0 });
    expect(result.report.entries.map((entry) => entry.path)).toEqual([copy]);
    const entry = entryAt(result, copy);
    expect(entry.verdict).toBe('keep');
    expect(entry.reason).toBe('grouped');
    expect(entry.detail).toBe('another copy in this folder must stay: .github');
  });

  it('lists the copies of a sibling repository of the workspace when cwd is another of its repositories', () => {
    const frontend = makeRepo('frontend');
    const backend = makeRepo('backend');
    const copy = workerCopy(getOmcRoot(root), backend);

    const result = runWorktreeReport({ cwd: frontend, idleDays: 0 });
    expect(result.report.entries.map((entry) => entry.path)).toContain(copy);
  });

  it('finds a repository whose name starts with a dot, without --scan', () => {
    const dotted = makeRepo('.dotrepo');
    // The copy lies outside the workspace, so only the repository itself can lead the report to it.
    const copy = join(home, 'dotrepo-copy');
    git(dotted, 'worktree', 'add', '-q', '--detach', copy, 'main');

    const result = runWorktreeReport({ cwd: root, idleDays: 0 });
    expect(result.report.entries.map((entry) => entry.path)).toContain(copy);
  });
});

describe('worktree report text', () => {
  it.skipIf(process.platform === 'win32')('lists the removable copies with their commands and says nothing was deleted', () => {
    const repo = makeRepo('app');
    const merged = detachedCopy(repo, 'merged');
    const dirty = detachedCopy(repo, 'dirty');
    write(join(dirty, 'draft.txt'), 'draft\n');
    ageCopy(merged);
    ageCopy(dirty);

    const text = formatWorktreeReport(report(repo));
    expect(text).toContain(`Repository ${repo} (compared with main as of the last fetch)`);
    expect(text).toContain(`  REMOVABLE  ${merged}  `);
    expect(text).toContain(`  KEEP       ${dirty}  `);
    expect(text).toContain('1 copy can be removed (');
    expect(text).toContain('Nothing was deleted.');
    expect(text.endsWith(`To remove:\n  git -C '${repo}' worktree remove '${merged}'`)).toBe(true);
  });

  it('says so when there are no extra copies', () => {
    const repo = makeRepo('app');
    expect(formatWorktreeReport(report(repo))).toBe('No extra worktrees found.');
  });
});
