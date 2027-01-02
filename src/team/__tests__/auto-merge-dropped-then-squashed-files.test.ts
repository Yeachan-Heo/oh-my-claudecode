// A held worker still has a dropped leader file without any text to compare, or an edited link, and squashes its commits after the reflogs expired.
import { describe, expect, it } from 'vitest';
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { blobHunksOf } from '../line-history.js';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

/** The text of a file, the target of a link, or null for no file. */
type Content = string | { link: string } | null;

describe('a held worker that squashed its commits with a file of the leader', () => {
  useDroppedCommitFixture();

  const write = (cwd: string, path: string, content: Content): void => {
    const file = join(cwd, path);
    if (existsSync(file) || lstatSync(file, { throwIfNoEntry: false })) unlinkSync(file);
    if (typeof content === 'string') writeFileSync(file, content);
    else if (content) symlinkSync(content.link, file);
  };
  const save = (cwd: string, message: string, files: Record<string, Content>): void => {
    for (const [path, content] of Object.entries(files)) {
      write(cwd, path, content);
      // Only the named files: the team state is in the same folder.
      if (content !== null) git(cwd, 'add', '--', path);
      else git(cwd, 'rm', '-q', '--cached', '--ignore-unmatch', '--', path);
    }
    git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
  };
  const LINES = Array.from({ length: 12 }, (_, i) => `const value${i} = ${i};`).join('\n') + '\n';

  const rows: Array<[string, { before?: string; dropped: Content; name?: string; kept: Content }]> = [
    ['a file that it emptied', { dropped: LINES, kept: '' }],
    ['a file that it renamed and emptied', { dropped: LINES, name: 'z.ts', kept: '' }],
    ['an empty file that it filled', { dropped: '', kept: 'own text\n' }],
    ['an empty file that it renamed and filled', { dropped: '', name: 'z.ts', kept: 'own text\n' }],
    ['a link that it renamed and changed', { dropped: { link: 'one.txt' }, name: 'z.ts', kept: { link: 'two.txt' } }],
    ['a link that it changed', { dropped: { link: 'one.txt' }, kept: { link: 'two.txt' } }],
    ['a binary file that it changed', { dropped: '\0\x01\x02\x03', kept: '\0\x01\x02\x04' }],
    ['a binary file that it renamed and changed', { dropped: '\0\x01\x02\x03'.repeat(40), name: 'z.ts', kept: `${'\0\x01\x02\x03'.repeat(39)}\0\x01\x02\x04` }],
    ['a file of only signs that it changed', { dropped: '{}\n', kept: '[]\n' }],
    ['a change of a binary file that it changed again', { before: '\0\x01\x02\x02', dropped: '\0\x01\x02\x03', kept: '\0\x01\x02\x04' }],
  ];

  it.each(rows.flatMap(([what, row]) => [
    ['holds it with', what, { ...row, then: 'squash' }],
    ['merges it once it took out', what, { ...row, then: 'take out' }],
    ['merges it with its own file made after it took out', what, { ...row, then: 'make again' }],
    ...(row.before === undefined ? [] : [['merges it with its own file made right after it took out', what, { ...row, then: 'make again unseen' }] as const]),
  ] as const))('%s %s', async (_name, _what, { before: original, dropped, name = 'y.ts', kept, then }) => {
    const cwd = fixture.workers[0]!.worktreePath;
    if (original !== undefined) save(config.repoRoot, 'Add the first version', { 'y.ts': original });
    const first: Content = original ?? null;
    const hasKept = (): boolean => leaderFiles().includes(name)
      && (original === undefined || git(config.repoRoot, 'rev-parse', `${config.leaderBranch}:${name}`) !== git(config.repoRoot, 'rev-parse', `${base}:${name}`));
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    const merged = commit(cwd, 'worker.txt', 'worker work\n');
    await poll(handle);
    expect(leaderFiles()).toContain('worker.txt');
    git(config.repoRoot, 'reset', '--hard', base);
    git(config.repoRoot, 'cherry-pick', merged);
    const before = fixture.getBranchSha(config.leaderBranch);

    save(config.repoRoot, 'Add the file', { 'y.ts': dropped });
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    if (name !== 'y.ts') {
      git(cwd, 'mv', 'y.ts', name);
      git(cwd, 'commit', '-m', 'Rename the file');
    }
    save(cwd, 'Change the file', { [name]: kept });
    save(config.repoRoot, 'Remove the file', { 'y.ts': first });
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker keeps its file.
    }
    save(cwd, 'Merge the leader', { 'y.ts': first, [name]: kept });
    git(config.repoRoot, 'reset', '--hard', before);
    await poll(handle);

    const squash = (): void => {
      git(config.repoRoot, 'reflog', 'expire', '--expire=all', '--all');
      git(cwd, 'reset', '--soft', merged);
      git(cwd, 'commit', '-q', '--allow-empty', '-m', 'Squash the work');
    };
    save(cwd, 'Newer work', { 'newer.txt': 'newer work\n' });
    squash();
    await poll(handle);
    expect(leaderFiles()).not.toContain('newer.txt');
    expect(hasKept()).toBe(false);
    if (then !== 'squash') {
      save(cwd, 'Take the file out', { [name]: first });
      if (then !== 'make again unseen') {
        await poll(handle);
        expect(leaderFiles()).toContain('newer.txt');
      }
      if (then !== 'take out') {
        save(cwd, 'Make an own file', { [name]: kept });
        await poll(handle);
      }
    }
    expect(hasKept()).toBe(then.startsWith('make again'));
    expect((await handle.drainAndStop()).unmerged).toHaveLength(then === 'squash' ? 1 : 0);
  });

  it('compares two file contents from a subfolder when Git leaves out what is outside of it', () => {
    const folder = join(config.repoRoot, 'sub');
    mkdirSync(folder);
    const [one, two] = ['first\n', 'second\n'].map((text) => {
      writeFileSync(join(folder, 'text'), text);
      return git(folder, 'hash-object', '-w', 'text');
    });
    git(folder, 'config', 'diff.relative', 'true');
    expect(blobHunksOf(folder, one!, two!)).toHaveLength(1);
  });

  it.each(['none', 'all'])('holds a worker for a dropped submodule with diff.ignoreSubmodules=%s', async (ignored) => {
    git(config.repoRoot, 'config', 'diff.ignoreSubmodules', ignored);
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    git(config.repoRoot, 'update-index', '--add', '--cacheinfo', `160000,${base},lib`);
    mkdirSync(join(config.repoRoot, 'lib'));
    git(config.repoRoot, 'commit', '-m', 'Add the submodule');
    const added = fixture.getBranchSha(config.leaderBranch);
    await poll(handle);
    git(config.repoRoot, 'reset', '--hard', base);
    git(cwd, 'cherry-pick', added);
    commit(cwd, 'newer.txt', 'newer work\n');
    await poll(handle);
    expect(leaderFiles()).not.toContain('lib');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });
});
