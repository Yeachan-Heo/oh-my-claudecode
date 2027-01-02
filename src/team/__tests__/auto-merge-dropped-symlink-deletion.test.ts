// The leader drops a commit that removed a line and a symlink; the worker keeps only the symlink deletion through a squash.
import { describe, expect, it } from 'vitest';
import { existsSync, lstatSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
const textWith = (calls: string[]): string => [
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls,
  ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`),
].join('\n');
const [ALL, KEPT] = [textWith(CALLS), textWith(CALLS.slice(1))];

describe('a worker that kept only the symlink deletion of a dropped commit through a squash', () => {
  useDroppedCommitFixture();

  const removeFile = (cwd: string, path: string): void => {
    const file = join(cwd, path);
    if (existsSync(file) || lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file);
  };
  const putLink = (cwd: string, target: string, path: string): void => {
    removeFile(cwd, path);
    symlinkSync(target, join(cwd, path));
  };

  it('holds it after it squashed its commits', async () => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    writeFileSync(join(root, 'x.ts'), ALL);
    putLink(root, 'x.ts', 'link');
    git(root, 'add', '--', 'x.ts', 'link');
    git(root, 'commit', '-m', 'Add the file and link');
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const handle = await start(base);

    writeFileSync(join(root, 'x.ts'), KEPT);
    git(root, 'add', '--', 'x.ts');
    git(root, 'rm', '-q', '--', 'link');
    git(root, 'commit', '-m', 'Remove the call and the link');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);

    writeFileSync(join(root, 'x.ts'), ALL);
    putLink(root, 'x.ts', 'link');
    git(root, 'add', '--', 'x.ts', 'link');
    git(root, 'commit', '-m', 'Restore the call and the link');

    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps the restored line and the deleted link below.
    }
    writeFileSync(join(cwd, 'x.ts'), ALL);
    removeFile(cwd, 'link');
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(root, 'reset', '--hard', base);
    await poll(handle);

    git(root, 'reflog', 'expire', '--expire=all', '--all');
    git(cwd, 'reset', '--soft', base);
    git(cwd, 'commit', '--allow-empty', '-m', 'Squash the work');
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  }, 60_000);
});
