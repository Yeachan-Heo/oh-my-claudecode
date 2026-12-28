import { beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, useMergeFixture } from './helpers/merge-fixture.js';

function gitStatusOk(cwd: string): boolean {
  return spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf-8' }).status === 0;
}

function gitIsDetached(cwd: string): boolean {
  return spawnSync('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd, stdio: 'pipe' }).status !== 0;
}

describe('auto-merge with submodule.recurse=true and an initialized submodule', () => {
  const context = useMergeFixture({ workerCount: 1 });
  let fixture: typeof context.fixture;
  let config: typeof context.config;

  beforeEach(() => {
    fixture = context.fixture;
    config = context.config;
  });

  function addInitializedSubmodule(): string {
    const { repoRoot } = config;
    const origin = join(repoRoot, '..', 'sub-origin');
    git(repoRoot, 'init', '-q', '-b', 'master', origin);
    git(origin, 'config', 'user.email', 'test@example.com');
    git(origin, 'config', 'user.name', 'Test User');
    writeFileSync(join(origin, 'sub.txt'), 'submodule\n');
    git(origin, 'add', 'sub.txt');
    git(origin, 'commit', '-m', 'submodule init');
    git(repoRoot, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', origin, 'sub');
    git(repoRoot, 'commit', '-m', 'add submodule');
    const base = git(repoRoot, 'rev-parse', 'HEAD');
    for (const worker of fixture.workers) git(worker.worktreePath, 'reset', '--hard', base);
    git(repoRoot, 'config', 'submodule.recurse', 'true');
    return base;
  }

  function mergerPath(): string {
    return join(config.repoRoot, '.omc', 'team', fixture.teamName, 'merger');
  }

  it('starts and merges a worker commit with the same repository settings as native Git', async () => {
    const base = addInitializedSubmodule();
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    // Native Git succeeds in the parent repository and in a plain worktree.
    expect(gitStatusOk(repoRoot)).toBe(true);
    const nativeWorktree = join(repoRoot, '..', 'native-wt');
    expect(() => git(repoRoot, 'worktree', 'add', '--force', '--detach', nativeWorktree, leaderBranch)).not.toThrow();

    const handle = await context.start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');

    await handle.pollOnce();

    expect(context.events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(context.ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'worker.txt'), 'utf-8')).toBe('worker\n');
    expect(await context.drain(handle)).toEqual({ unmerged: [] });
  }, 30_000);

  it('detaches a reused merger without recursing into the submodule', async () => {
    addInitializedSubmodule();
    const { repoRoot, leaderBranch } = config;
    const merger = mergerPath();
    git(repoRoot, 'worktree', 'add', '--force', merger, leaderBranch);

    const handle = await context.start();

    expect(gitIsDetached(merger)).toBe(true);
    expect(gitStatusOk(merger)).toBe(true);
    await context.drain(handle);
  }, 30_000);

  it('refreshes a detached merger and publishes a worker commit', async () => {
    const base = addInitializedSubmodule();
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const merger = mergerPath();
    git(repoRoot, 'worktree', 'add', '--force', '--detach', '--no-checkout', merger, leaderBranch);
    git(merger, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD');

    const handle = await context.start();
    await handle.registerWorker(worker.name, base);
    const sha = await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');

    await handle.pollOnce();

    expect(context.events()).toContainEqual(expect.objectContaining({ type: 'merge_succeeded' }));
    expect(context.ancestryStatus(sha)).toBe(0);
    expect(readFileSync(join(repoRoot, 'worker.txt'), 'utf-8')).toBe('worker\n');
    await context.drain(handle);
  }, 30_000);

  it('refreshes a detached merger during drain without recursing into the submodule', async () => {
    addInitializedSubmodule();
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const merger = mergerPath();
    git(repoRoot, 'worktree', 'add', '--force', '--detach', '--no-checkout', merger, leaderBranch);
    git(merger, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD');
    const handle = await context.start();
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');
    await handle.registerWorker(worker.name);

    await context.drain(handle);

    expect(context.events().some(event => event.type === 'merge_conflict'
      && String(event.reason).includes('git_check_failed'))).toBe(false);
    expect(gitStatusOk(merger)).toBe(true);
  }, 30_000);

  it('aborts a failed merge in the scratch merger without recursing into the submodule', async () => {
    const base = addInitializedSubmodule();
    const { repoRoot, leaderBranch } = config;
    const worker = fixture.workers[0];
    const merger = mergerPath();
    git(repoRoot, 'worktree', 'add', '--force', '--detach', '--no-checkout', merger, leaderBranch);
    git(merger, 'read-tree', '--reset', '-u', '--no-recurse-submodules', 'HEAD');
    context.installGitHook('pre-merge-commit', 'exit 1');
    const handle = await context.start();
    await handle.registerWorker(worker.name, base);
    await fixture.commitFile(worker.name, 'worker.txt', 'worker\n');

    await handle.pollOnce();

    expect(context.events()).toContainEqual(expect.objectContaining({ type: 'merge_conflict' }));
    expect(context.ancestryStatus(context.fixture.getBranchSha(worker.branch))).toBe(1);
    expect(gitStatusOk(merger)).toBe(true);
    expect(git(merger, 'status', '--porcelain')).toBe('');
    await context.drain(handle);
  }, 30_000);
});
