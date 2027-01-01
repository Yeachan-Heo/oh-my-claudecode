// The leader drops a submodule, or a change of one, and its removal. The worker had pointed it to another commit before it took the removal.
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const [FIRST, FAST, SLOW, OWN] = ['1', '2', '3', '4'].map((digit) => digit.repeat(40)) as [string, string, string, string];

describe('a dropped submodule that the worker pointed to another commit', () => {
  useDroppedCommitFixture();

  /** Commits the submodules as given, or without them for null, also as a merge with `other`. Their commits are in no repository here. */
  const point = (cwd: string, links: Record<string, string | null>, other?: string): void => {
    for (const [path, sha] of Object.entries(links)) {
      if (sha === null) git(cwd, 'update-index', '--force-remove', '--', path);
      else git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${sha},${path}`);
    }
    const tree = git(cwd, 'write-tree');
    git(cwd, 'reset', '--hard', git(cwd, 'commit-tree', tree, '-p', 'HEAD', ...(other === undefined ? [] : ['-p', other]), '-m', 'Point the submodule'));
  };

  interface Steps { before: string | null; kept: Record<string, string | null>; squash?: boolean; later?: Array<Record<string, string | null>> }

  /** The leader points `lib` from `before` to another commit and back, and is reset. The worker keeps `kept` through that and commits each of `later`. */
  async function run({ before, kept, squash = false, later = [] }: Steps): Promise<string> {
    const cwd = fixture.workers[0]!.worktreePath;
    if (before !== null) point(config.repoRoot, { lib: before });
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    point(config.repoRoot, { lib: FAST });
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    point(cwd, kept);
    point(config.repoRoot, { lib: before });
    point(cwd, {}, fixture.getBranchSha(config.leaderBranch));
    git(config.repoRoot, 'reset', '--hard', base);
    if (squash) {
      await poll(handle);
      git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
      git(cwd, 'reset', '--soft', base);
      git(cwd, 'commit', '-m', 'Squash the work');
    }
    for (const links of later) point(cwd, links);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  it.each([
    ['holds', 'kept the added one', { before: null, kept: { lib: FAST } }],
    ['holds', 'changed the added one', { before: null, kept: { lib: SLOW } }],
    ['holds', 'moved and changed the added one', { before: null, kept: { lib: null, vendor: FAST }, later: [{ vendor: SLOW }] }],
    ['holds', 'changed it again', { before: FIRST, kept: { lib: SLOW } }],
    ['releases', 'took the added one out and then made its own', { before: null, kept: { lib: SLOW }, later: [{ lib: null }, { lib: OWN }] }],
  ].flatMap(([result, what, steps]) => [
    [result, what, steps], [result, `squashed its commits and ${what}`, { ...(steps as Steps), squash: true }],
  ]).concat([
    ['releases', 'squashed its commits, took the commit before and then another one', { before: FIRST, kept: { lib: SLOW }, squash: true, later: [{ lib: FIRST }, { lib: OWN }] }],
  ]) as Array<[string, string, Steps]>)('%s a worker that %s', async (result, _what, steps) => {
    expect(await run(steps)).toBe(result === 'holds' ? 'held' : 'merged');
  });

  it('holds a worker that changed the added one when Git leaves out submodules', async () => {
    git(config.repoRoot, 'config', 'diff.ignoreSubmodules', 'all');
    expect(await run({ before: null, kept: { lib: SLOW } })).toBe('held');
  });
});
