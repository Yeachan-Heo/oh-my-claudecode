// The leader drops a call. The worker moved it to another file in one commit, with other values and other spaces.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, mergeLeader, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const list = (...entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;

describe('dropped calls that the worker moved to another file', () => {
  useDroppedCommitFixture();

  it.each([
    ['retry(2);', 'held'],
    ['retry (2);', 'held'],
    ['retry( 2 );', 'held'],
    ['retry = 2;', 'merged'],
    ['- retry 2', 'merged'],
  ])('with `%s` there, a worker is %s', async (moved, result) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'data.txt', list());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'data.txt', list('retry(1);'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'data.txt', list());
    writeFileSync(join(cwd, 'moved.txt'), `${moved}\n`);
    git(cwd, 'add', '--', 'moved.txt');
    commit(cwd, 'data.txt', list());
    mergeLeader(cwd);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt') ? 'merged' : 'held').toBe(result);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(result === 'merged' ? 0 : 1);
  }, 60_000);
});
