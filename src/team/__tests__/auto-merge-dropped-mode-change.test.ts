// The leader drops a commit that made two files executable; the worker keeps one mode change through a squash.
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const TEXT = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join('\n') + '\n';

describe('a worker that kept a dropped executable-bit change through a squash', () => {
  useDroppedCommitFixture();

  const modes = (): string => git(config.repoRoot, 'ls-tree', config.leaderBranch, '--', 'a.txt', 'b.txt');
  const setModes = (cwd: string, files: Array<[string, boolean]>): void => {
    for (const [path, executable] of files) {
      writeFileSync(join(cwd, path), TEXT);
      chmodSync(join(cwd, path), executable ? 0o755 : 0o644);
    }
    git(cwd, 'add', '--', ...files.map(([path]) => path));
  };

  it.each([
    ['holds it while it squashed its commits', true, false],
    ['holds it after a merge that conflicted while the leader had both changes again', true, true],
    ['merges it when it took back both changes', false, false],
  ])('%s', async (_name, kept, conflict) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    writeFileSync(join(root, 'a.txt'), TEXT);
    writeFileSync(join(root, 'b.txt'), TEXT);
    git(root, 'add', '--', 'a.txt', 'b.txt');
    git(root, 'commit', '-m', 'Add two text files');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const merged = commit(cwd, 'worker.txt', 'worker work\n');
    await poll(handle);
    expect(leaderFiles()).toContain('worker.txt');
    git(root, 'reset', '--hard', base);
    git(root, 'cherry-pick', merged);

    const before = fixture.getBranchSha(config.leaderBranch);
    setModes(root, [['a.txt', true], ['b.txt', true]]);
    git(root, 'commit', '-m', 'Make both files executable');
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    setModes(root, [['a.txt', false], ['b.txt', false]]);
    git(root, 'commit', '-m', 'Restore the file modes');
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps one executable bit, or none, below.
    }
    setModes(cwd, [['a.txt', kept], ['b.txt', false]]);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(root, 'reset', '--hard', before);
    if (!kept) {
      commit(cwd, 'newer.txt', 'newer work\n');
      await poll(handle);
      expect(leaderFiles()).toContain('newer.txt');
      expect((await handle.drainAndStop()).unmerged).toHaveLength(0);
      return;
    }
    await poll(handle);

    git(root, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--soft', merged);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    if (conflict) {
      commit(root, 'shared.txt', 'text of the leader\n');
      commit(cwd, 'shared.txt', 'text of the worker\n');
      const without = fixture.getBranchSha(config.leaderBranch);
      setModes(root, [['a.txt', true], ['b.txt', true]]);
      git(root, 'commit', '-m', 'Make both files executable again');
      await poll(handle);
      git(root, 'reset', '--hard', without);
      git(root, 'reflog', 'expire', '--expire=all', '--all');
      commit(cwd, 'shared.txt', 'text of the leader\n');
      await poll(handle);
    }
    expect(modes()).toMatch(/^100644 blob \S+\ta\.txt\n100644 blob \S+\tb\.txt$/);
    expect(leaderFiles()).not.toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  }, 60_000);
});
