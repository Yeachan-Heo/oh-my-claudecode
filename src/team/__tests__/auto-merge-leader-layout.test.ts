import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function expectLeftoverReason(reason: unknown, repoRoot: string): void {
  const text = String(reason);
  expect(text).toContain('leader branch did not move');
  expect(text).toContain('Merged changes from ');
  expect(text).toContain("may be left in the leader's files and index");
  expect(text).toContain('nothing was undone');
  expect(text).toContain('retried on the next poll');
  expect(text).toContain(`git -C ${repoRoot} status`);
}

describe('auto-merge leader layout after a refused fast-forward', () => {
  const context = useMergeFixture();
  const { start, drain, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function commitBase(fn: () => void): string {
    const { repoRoot } = config;
    fn();
    git(repoRoot, 'add', '-A', '--', '.', ':(exclude).omc');
    git(repoRoot, 'commit', '-m', 'base layout');
    return git(repoRoot, 'rev-parse', 'HEAD');
  }

  function rejectLeaderFastForward(): void {
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${config.leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      '    echo "refused $ref" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
  }

  function workerCommit(workerPath: string, message: string): string {
    git(workerPath, 'add', '-A', '--', '.', ':(exclude).omc');
    git(workerPath, 'commit', '-m', message);
    return git(workerPath, 'rev-parse', 'HEAD');
  }

  function commitIndexCandidate(base: string, workerBranch: string, prepare: (env: NodeJS.ProcessEnv) => void, message: string): string {
    const { repoRoot } = config;
    const indexPath = join(repoRoot, '.git', `layout-test-index-${Date.now()}-${Math.random()}`);
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    execFileSync('git', ['read-tree', base], { cwd: repoRoot, env, stdio: 'pipe' });
    prepare(env);
    const tree = execFileSync('git', ['write-tree'], { cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe' }).trim();
    const commit = execFileSync('git', ['commit-tree', tree, '-p', base, '-m', message], {
      cwd: repoRoot, env, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    rmSync(indexPath, { force: true });
    git(repoRoot, 'update-ref', `refs/heads/${workerBranch}`, commit);
    return commit;
  }

  function setupSubmoduleBase(): { base: string; subSha: string } {
    const { repoRoot } = config;
    const subrepo = join(repoRoot, '..', 'layout-subrepo');
    mkdirSync(subrepo);
    git(subrepo, 'init', '-b', 'main');
    git(subrepo, 'config', 'user.email', 'test@example.com');
    git(subrepo, 'config', 'user.name', 'Test User');
    git(subrepo, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(subrepo, 'inside.txt'), 'inside\n');
    git(subrepo, 'add', 'inside.txt');
    git(subrepo, 'commit', '-m', 'inside');
    const subSha = git(subrepo, 'rev-parse', 'HEAD');
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', subrepo, 'entry');
    git(repoRoot, 'commit', '-m', 'add submodule');
    return { base: git(repoRoot, 'rev-parse', 'HEAD'), subSha };
  }

  function prepareSubmoduleToDirectoryCandidate(base: string, workerBranch: string): string {
    return commitIndexCandidate(base, workerBranch, env => {
      const { repoRoot } = config;
      execFileSync('git', ['update-index', '--force-remove', 'entry'], { cwd: repoRoot, env, stdio: 'pipe' });
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repoRoot, input: 'child\n', encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},entry/child.txt`], {
        cwd: repoRoot, env, stdio: 'pipe',
      });
    }, 'submodule to directory');
  }

  it('publishes a file replaced by a directory', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => writeFileSync(join(repoRoot, 'entry'), 'file\n'));
    git(worker.worktreePath, 'reset', '--hard', base);
    git(worker.worktreePath, 'rm', '--', 'entry');
    mkdirSync(join(worker.worktreePath, 'entry'));
    writeFileSync(join(worker.worktreePath, 'entry', 'child.txt'), 'child\n');
    const sha = workerCommit(worker.worktreePath, 'file to directory');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'merge-base', '--is-ancestor', sha, `refs/heads/${leaderBranch}`)).toBe('');
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    expect(git(repoRoot, 'status', '--porcelain', '--', 'entry', 'target', '.gitmodules')).toBe('');
  });

  it('leaves a file replaced by a directory as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => writeFileSync(join(repoRoot, 'entry'), 'file\n'));
    git(worker.worktreePath, 'reset', '--hard', base);
    git(worker.worktreePath, 'rm', '--', 'entry');
    mkdirSync(join(worker.worktreePath, 'entry'));
    writeFileSync(join(worker.worktreePath, 'entry', 'child.txt'), 'child\n');
    const candidate = workerCommit(worker.worktreePath, 'file to directory');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(lstatSync(join(repoRoot, 'entry')).isDirectory()).toBe(true);
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${candidate}^{tree}`));
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused refs/heads/');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it('publishes a directory replaced by a file', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => {
      mkdirSync(join(repoRoot, 'entry'));
      writeFileSync(join(repoRoot, 'entry', 'child.txt'), 'child\n');
    });
    git(worker.worktreePath, 'reset', '--hard', base);
    rmSync(join(worker.worktreePath, 'entry'), { recursive: true });
    writeFileSync(join(worker.worktreePath, 'entry'), 'file\n');
    const sha = workerCommit(worker.worktreePath, 'directory to file');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'merge-base', '--is-ancestor', sha, `refs/heads/${leaderBranch}`)).toBe('');
    expect(readFileSync(join(repoRoot, 'entry'), 'utf8')).toBe('file\n');
    expect(git(repoRoot, 'status', '--porcelain', '--', 'entry', 'target', '.gitmodules')).toBe('');
  });

  it('leaves a directory replaced by a file as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => {
      mkdirSync(join(repoRoot, 'entry'));
      writeFileSync(join(repoRoot, 'entry', 'child.txt'), 'child\n');
    });
    git(worker.worktreePath, 'reset', '--hard', base);
    rmSync(join(worker.worktreePath, 'entry'), { recursive: true });
    writeFileSync(join(worker.worktreePath, 'entry'), 'file\n');
    const candidate = workerCommit(worker.worktreePath, 'directory to file');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(lstatSync(join(repoRoot, 'entry')).isFile()).toBe(true);
    expect(readFileSync(join(repoRoot, 'entry'), 'utf8')).toBe('file\n');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${candidate}^{tree}`));
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused refs/heads/');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it.skipIf(process.platform === 'win32')('publishes a symlink replaced by a directory', async () => {
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => {
      mkdirSync(join(repoRoot, 'target'));
      writeFileSync(join(repoRoot, 'target', 'kept.txt'), 'kept\n');
      symlinkSync('target', join(repoRoot, 'entry'));
    });
    git(worker.worktreePath, 'reset', '--hard', base);
    rmSync(join(worker.worktreePath, 'entry'));
    rmSync(join(worker.worktreePath, 'target'), { recursive: true });
    mkdirSync(join(worker.worktreePath, 'entry'));
    writeFileSync(join(worker.worktreePath, 'entry', 'child.txt'), 'child\n');
    const sha = workerCommit(worker.worktreePath, 'symlink to directory');
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'merge-base', '--is-ancestor', sha, `refs/heads/${leaderBranch}`)).toBe('');
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    expect(git(repoRoot, 'status', '--porcelain', '--', 'entry', 'target', '.gitmodules')).toBe('');
  });

  it.skipIf(process.platform === 'win32')('leaves a symlink replaced by a directory as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = commitBase(() => {
      mkdirSync(join(repoRoot, 'target'));
      writeFileSync(join(repoRoot, 'target', 'kept.txt'), 'kept\n');
      symlinkSync('target', join(repoRoot, 'entry'));
    });
    git(worker.worktreePath, 'reset', '--hard', base);
    rmSync(join(worker.worktreePath, 'entry'));
    rmSync(join(worker.worktreePath, 'target'), { recursive: true });
    mkdirSync(join(worker.worktreePath, 'entry'));
    writeFileSync(join(worker.worktreePath, 'entry', 'child.txt'), 'child\n');
    const candidate = workerCommit(worker.worktreePath, 'symlink to directory');
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(lstatSync(join(repoRoot, 'entry')).isDirectory()).toBe(true);
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    expect(existsSync(join(repoRoot, 'target'))).toBe(false);
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${candidate}^{tree}`));
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused refs/heads/');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it.skipIf(process.platform === 'win32')('publishes a submodule replaced by a directory', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { base } = setupSubmoduleBase();
    const candidate = prepareSubmoduleToDirectoryCandidate(base, worker.branch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);

    await handle.pollOnce();

    expect(events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(git(repoRoot, 'merge-base', '--is-ancestor', candidate, `refs/heads/${config.leaderBranch}`)).toBe('');
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    await drain(handle);
  });

  it.skipIf(process.platform === 'win32')('leaves a submodule replaced by a directory as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const { base, subSha } = setupSubmoduleBase();
    prepareSubmoduleToDirectoryCandidate(base, worker.branch);
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'ls-files', '--stage', '--', 'entry')).toContain('entry/child.txt');
    expect(git(repoRoot, 'ls-files', '--stage', '--', 'entry')).not.toContain(`160000 ${subSha}`);
    expect(lstatSync(join(repoRoot, 'entry')).isDirectory()).toBe(true);
    expect(readFileSync(join(repoRoot, 'entry', 'inside.txt'), 'utf8')).toBe('inside\n');
    expect(readFileSync(join(repoRoot, 'entry', 'child.txt'), 'utf8')).toBe('child\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    const reason = String(blocked?.reason);
    expect(reason).toContain('refused refs/heads/');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });
});
