// The leader drops a binary file that a worker keeps under a new name, and then has another file at the old path.
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

// Without a word, so that no line shows where the file came from, and too short for Git to see the edited file as a renamed one.
const DROPPED = '\0\x01\x02\x03';
const EDITED = '\0\x01\x02\x05';

describe('a worker that kept a dropped binary file under a new name while its old path is used again', () => {
  useDroppedCommitFixture();

  it.each(([
    ['a text', 'notes of the leader\n'],
    ['another binary file', '\0\x07\x08\x09'],
  ] as const).flatMap(([what, content]) => (['squashed on top of it', 'merged it', 'merged and squashed it'] as const).flatMap((way) => ([
    [what, content, way, 'keeps the edited file', 'held'],
    [what, content, way, 'took the file out', 'merged'],
  ] as const))).concat([
    ['the dropped file again', DROPPED, 'squashed on top of it', 'keeps the edited file', 'merged'],
  ] as never))('with $0 there, a worker that $2 and $3 is $4', async (_what, content, way, state, result) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    // Only the record of the held worker shows then what it had.
    const expireReflogs = (): string => git(root, 'reflog', 'expire', '--expire=all', '--all');
    commit(root, 'x.bin', DROPPED);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'x.bin', 'z.bin');
    git(cwd, 'commit', '-m', 'Rename the file');
    commit(cwd, 'z.bin', EDITED);

    git(root, 'rm', '-q', 'x.bin');
    git(root, 'commit', '-m', 'Delete the file');
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    // The leader drops both commits, so that the file is in no history of it.
    git(root, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles()).not.toContain('z.bin');
    commit(root, 'x.bin', content);
    if (way !== 'squashed on top of it') {
      try {
        git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
      } catch {
        // A conflict: the versions are set below.
      }
      git(cwd, 'checkout', config.leaderBranch, '--', 'x.bin');
    } else {
      expireReflogs();
      git(cwd, 'reset', '--hard', config.leaderBranch);
    }
    if (state === 'took the file out') {
      git(cwd, 'rm', '-q', '-f', '--ignore-unmatch', 'z.bin');
      git(cwd, 'commit', '--allow-empty', '-m', 'Take the file out');
    } else commit(cwd, 'z.bin', `${EDITED}\x06`);
    if (way === 'merged and squashed it') {
      expireReflogs();
      git(cwd, 'reset', '--soft', base);
      git(cwd, 'commit', '-m', 'Squash the work');
    }
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    const { unmerged } = await handle.drainAndStop();
    expect(unmerged).toHaveLength(merged ? 0 : 1);
    expect(merged ? 'merged' : 'held').toBe(result);
  }, 60_000);
});
