// The leader drops a commit that removed a line and a symlink or submodule; the worker keeps only the deletion of the latter through a squash.
import { describe, expect, it } from 'vitest';
import { lstatSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const CALLS = ['openFirst();', 'openSecond();', 'openThird();'];
const textWith = (calls: string[]): string => [
  ...Array.from({ length: 12 }, (_, i) => `export const before${i} = ${i};`), ...calls,
  ...Array.from({ length: 12 }, (_, i) => `export const after${i} = ${i};`),
].join('\n');
const [ALL, KEPT] = [textWith(CALLS), textWith(CALLS.slice(1))];

describe('a worker that kept only the symlink or submodule deletion of a dropped commit through a squash', () => {
  useDroppedCommitFixture();

  const removeFile = (cwd: string, path: string): void => {
    const file = join(cwd, path);
    const found = lstatSync(file, { throwIfNoEntry: false });
    if (found?.isDirectory()) rmdirSync(file);
    else if (found) unlinkSync(file);
  };
  const put = (cwd: string, kind: string, path: string): void => {
    removeFile(cwd, path);
    if (kind === 'symlink') symlinkSync('x.ts', join(cwd, path));
    else {
      mkdirSync(join(cwd, path));
      git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${'1'.repeat(40)},${path}`);
    }
  };

  it.each([
    ['holds it after it squashed its commits', 'symlink', true],
    ['holds it for a submodule', 'submodule', true],
    ['merges it when it put the symlink back', 'symlink', false],
    ['merges it when it put the submodule back', 'submodule', false],
  ])('%s', async (_name, kind, kept) => {
    const root = config.repoRoot;
    const cwd = fixture.workers[0]!.worktreePath;
    writeFileSync(join(root, 'x.ts'), ALL);
    put(root, kind, 'link');
    git(root, 'add', '--', 'x.ts', 'link');
    git(root, 'commit', '-m', 'Add the file and link');
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const handle = await start(base);

    writeFileSync(join(root, 'x.ts'), KEPT);
    git(root, 'add', '--', 'x.ts');
    removeFile(root, 'link');
    git(root, 'add', '-A', '--', 'link');
    git(root, 'commit', '-m', 'Remove the call and the link');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);

    writeFileSync(join(root, 'x.ts'), ALL);
    put(root, kind, 'link');
    git(root, 'add', '--', 'x.ts', 'link');
    git(root, 'commit', '-m', 'Restore the call and the link');

    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps the restored line and the deleted link below.
    }
    writeFileSync(join(cwd, 'x.ts'), ALL);
    if (kept) removeFile(cwd, 'link');
    else put(cwd, kind, 'link');
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(root, 'reset', '--hard', base);
    if (!kept) {
      commit(cwd, 'newer.txt', 'newer work\n');
      await poll(handle);
      expect(leaderFiles()).toContain('newer.txt');
      expect((await handle.drainAndStop()).unmerged).toHaveLength(0);
      return;
    }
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
