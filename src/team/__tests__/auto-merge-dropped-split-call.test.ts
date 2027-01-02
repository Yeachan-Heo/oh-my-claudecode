// The leader drops a call line, and the worker replaces it with an invocation split over two adjacent lines.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const list = (...entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;

describe('dropped leader calls that the worker split over two adjacent lines', () => {
  useDroppedCommitFixture();

  it('holds a worker that replaced an inherited call with one split over two lines', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'data.txt', list());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'data.txt', list('enableFast();'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'data.txt', list());
    commit(cwd, 'data.txt', list('enableSlow', '();'));
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its split call below.
    }
    writeFileSync(join(cwd, 'data.txt'), list('enableSlow', '();'));
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  }, 60_000);
});
