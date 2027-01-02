import { beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('auto-merge leader index left after a refused fast-forward', () => {
  const context = useMergeFixture();
  const { start, events, installGitHook } = context;
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    ({ fixture, config } = context);
  });

  function rejectLeaderFastForward(edit?: string): void {
    installGitHook('reference-transaction', [
      '[ "$1" = prepared ] || exit 0',
      'while read old new ref; do',
      `  if [ "$ref" = "refs/heads/${config.leaderBranch}" ] && [ "$old" != "$new" ]; then`,
      ...(edit ? [edit] : []),
      '    echo "refused $ref" >&2',
      '    exit 1',
      '  fi',
      'done',
    ].join('\n'));
  }

  function workerCommit(workerPath: string, base: string, files: Record<string, string>): void {
    git(workerPath, 'reset', '--hard', base);
    for (const [path, content] of Object.entries(files)) {
      const absolute = join(workerPath, path);
      mkdirSync(join(absolute, '..'), { recursive: true });
      writeFileSync(absolute, content);
    }
    git(workerPath, 'add', '-A', '--', ...Object.keys(files));
    git(workerPath, 'commit', '-m', 'worker change');
  }

  function indexFlags(): string {
    return git(config.repoRoot, 'ls-files', '-v', '--stage');
  }

  function indexFlagsSparse(): string {
    return git(config.repoRoot, 'ls-files', '--sparse', '-v', '--stage');
  }

  function status(paths: string[]): string {
    return git(config.repoRoot, 'status', '--porcelain=v1', '--untracked-files=all', '--', ...paths);
  }

  function baseCommit(files: Record<string, string>): string {
    const { repoRoot } = config;
    for (const [path, content] of Object.entries(files)) {
      const absolute = join(repoRoot, path);
      mkdirSync(join(absolute, '..'), { recursive: true });
      writeFileSync(absolute, content);
    }
    git(repoRoot, 'add', '--', ...Object.keys(files));
    git(repoRoot, 'commit', '-m', 'base files');
    return git(repoRoot, 'rev-parse', 'HEAD');
  }

  it('leaves a skip-worktree checkout as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({ 'sparse.txt': 'base\n', 'other.txt': 'other\n' });
    git(repoRoot, 'update-index', '--skip-worktree', 'sparse.txt');
    rmSync(join(repoRoot, 'sparse.txt'));
    workerCommit(worker.worktreePath, base, { 'sparse.txt': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${worker.branch}^{tree}`));
    expect(indexFlags()).toContain('S 100644 ');
    expect(existsSync(join(repoRoot, 'sparse.txt'))).toBe(true);
    expect(readFileSync(join(repoRoot, 'other.txt'), 'utf8')).toBe('other\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it('leaves an assume-unchanged checkout as Git left it and reports it', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({ 'assumed.txt': 'base\n' });
    git(repoRoot, 'update-index', '--assume-unchanged', 'assumed.txt');
    workerCommit(worker.worktreePath, base, { 'assumed.txt': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${worker.branch}^{tree}`));
    expect(readFileSync(join(repoRoot, 'assumed.txt'), 'utf8')).toBe('worker\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it('preserves an intent-to-add entry when the merge is refused', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({ 'README.md': 'base\n' });
    writeFileSync(join(repoRoot, 'draft.txt'), '');
    git(repoRoot, 'add', '-N', 'draft.txt');
    const beforeFlags = indexFlags();
    const beforeStatus = status(['draft.txt', 'README.md']);
    workerCommit(worker.worktreePath, base, { 'draft.txt': 'worker\n', 'README.md': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(indexFlags()).toBe(beforeFlags);
    expect(status(['draft.txt', 'README.md'])).toBe(beforeStatus);
    expect([...indexFlags().matchAll(/\t(.*)$/gm)].map(match => match[1])).toContain('draft.txt');
    const reason = String(events().find(event => event.type === 'leader_blocked')?.reason);
    expect(reason).toMatch(/local changes|overwritten/i);
    expect(reason).not.toContain('Merged changes from ');
    expect(reason).not.toContain('nothing was undone');
  });

  it.skipIf(process.platform === 'win32')('preserves skip-worktree flags in a sparse index', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({
      'included/file.txt': 'included\n',
      'excluded/file.txt': 'excluded\n',
    });
    git(repoRoot, 'sparse-checkout', 'init', '--cone', '--sparse-index');
    git(repoRoot, 'sparse-checkout', 'set', 'included');
    const beforeSparseFlags = indexFlagsSparse();
    workerCommit(worker.worktreePath, base, { 'excluded/file.txt': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(beforeSparseFlags).toContain('S 040000 ');
    expect(indexFlagsSparse()).toContain('S 040000 ');
    expect(indexFlags()).toContain('S 100644 ');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${worker.branch}^{tree}`));
    expect(existsSync(join(repoRoot, 'excluded', 'file.txt'))).toBe(false);
    const blocked = events().find(event => event.type === 'leader_blocked');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it('preserves a split index when the merge is refused', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({ 'README.md': 'base\n', 'other.txt': 'other\n' });
    git(repoRoot, 'update-index', '--split-index');
    git(repoRoot, 'config', 'core.splitIndex', 'true');
    workerCommit(worker.worktreePath, base, { 'README.md': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward();

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'config', 'core.splitIndex')).toBe('true');
    expect(git(repoRoot, 'write-tree')).toBe(git(repoRoot, 'rev-parse', `${worker.branch}^{tree}`));
    expect(readFileSync(join(repoRoot, 'README.md'), 'utf8')).toBe('worker\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });

  it('preserves index changes made during the refused merge and reports them', async () => {
    const { repoRoot } = config;
    const worker = fixture.workers[0];
    const base = baseCommit({ 'README.md': 'base\n' });
    const beforeFlags = indexFlags();
    workerCommit(worker.worktreePath, base, { 'README.md': 'worker\n' });
    const handle = await start();
    await handle.registerWorker(worker.name, base);
    rejectLeaderFastForward([
      '    printf "user staged\\n" > user.txt',
      '    git add user.txt',
    ].join('\n'));

    await handle.pollOnce();

    expect(git(repoRoot, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(repoRoot, 'ls-files', '--stage', '--', 'user.txt')).toContain('user.txt');
    expect(indexFlags()).not.toBe(beforeFlags);
    expect(readFileSync(join(repoRoot, 'user.txt'), 'utf8')).toBe('user staged\n');
    const blocked = events().find(event => event.type === 'leader_blocked');
    expectLeftoverReason(blocked?.reason, repoRoot);
  });
});
