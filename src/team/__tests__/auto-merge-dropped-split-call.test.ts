// The leader drops a call line, and the worker replaces it with an invocation split over two adjacent lines.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const list = (...entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;

describe('dropped leader calls that the worker split over two adjacent lines', () => {
  useDroppedCommitFixture();

  it.each([
    ['holds a worker that replaced an inherited call with one split over two lines', ['enableSlow', '();'], true],
    ['holds it with a comment behind the first line', ['enableSlow // now', '(1);'], true],
    ['holds it with a long comment there', [`enableSlow // ${'now '.repeat(150)}`, '(1);'], true],
    ['holds it with a call through an element', ['handlers["slow"]', '(1);'], true],
    ['holds it with a constructor without brackets', ['new', 'Slow;'], true],
    ['holds it with such a constructor behind another word', ['await new', 'Slow;'], true],
    ['merges one that replaced it with keywords', ['return', 'true;'], false],
    ['merges one that replaced it with a text in brackets on a line of its own', ['- use the other mode', '(slow)'], false],
  ])('%s', async (_name, lines, held) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'data.txt', list());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'data.txt', list('enableFast();'));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'data.txt', list());
    commit(cwd, 'data.txt', list(...lines));
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its split call below.
    }
    writeFileSync(join(cwd, 'data.txt'), list(...lines));
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(!held);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(held ? 1 : 0);
  }, 60_000);
});
