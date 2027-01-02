// The leader drops a commit that added or changed a symlink. The worker pointed it somewhere else and then squashed its commits.
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('a dropped symlink that the worker pointed somewhere else', () => {
  useDroppedCommitFixture();

  /** Commits the symlink with this target, or without it for null. */
  const link = (cwd: string, target: string | null): void => {
    git(cwd, 'rm', '--quiet', '--force', '--ignore-unmatch', '--', 'link');
    if (target !== null) {
      symlinkSync(target, join(cwd, 'link'));
      git(cwd, 'add', '--', 'link');
    }
    git(cwd, 'commit', '--allow-empty', '-m', 'Set the link');
  };

  it.each([
    ['holds it with a target of only signs', null, '.', ['..'], 'held'],
    ['holds it with a target that has a name', null, 'one.txt', ['two.txt'], 'held'],
    ['holds it with a changed target', '.', '..', ['../..'], 'held'],
    ['holds it when it changed the target after the squash', null, '.', ['..', '../..'], 'held'],
    ['merges it once it took the link out', null, '.', ['..', null], 'merged'],
    ['merges it once it took the link out and made its own', null, '.', ['..', null, '../..'], 'merged'],
    ['merges it once it has the target before', '.', '..', ['../..', '.'], 'merged'],
  ] as Array<[string, string | null, string, Array<string | null>, string]>)('%s', async (_name, before, added, [kept, ...later], result) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    link(root, before);
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    link(root, added);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    link(cwd, kept!);
    git(root, 'reset', '--hard', base);
    await poll(handle);
    git(root, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--soft', base);
    git(cwd, 'commit', '-m', 'Squash the work');
    for (const target of later) link(cwd, target);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'merged' : 'held').toBe(result);
  }, 60_000);
});
