// The leader drops commits that a worker still has in a renamed, copied or restored file, or as an edited line.
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, restoredText, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('dropped leader commits that a worker still has', () => {
  useDroppedCommitFixture();

  it('holds a worker that kept an edited line in a renamed file the leader added and then dropped', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[
      ...(limit === undefined ? [] : [`const limit = ${limit};`]),
      ...lines,
    ].join('\n')}\n`;
    commit(config.repoRoot, 'other.txt', 'base\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'config.js', 'renamed.js');
    commit(cwd, 'renamed.js', body(250));
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Remove config');
    expect(spawnSync('git', ['merge', '--no-edit', config.leaderBranch], { cwd }).status).not.toBe(0);
    writeFileSync(join(cwd, 'renamed.js'), body(250));
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--no-edit');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('renamed.js');
    expect(leaderFiles()).not.toContain('config.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it('holds a worker that kept an edited copy of a line the leader added and then dropped', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[
      ...(limit === undefined ? [] : [`const limit = ${limit};`]),
      ...lines,
    ].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    commit(config.repoRoot, 'other.txt', 'base\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    writeFileSync(join(cwd, 'copy.js'), body(100));
    git(cwd, 'add', '--', 'copy.js');
    git(cwd, 'commit', '-m', 'Copy the config');
    commit(cwd, 'copy.js', body(250));
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('copy.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it('merges a worker that removed another identical line when the leader dropped a removal and its restore', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (missing: number[] = []): string => [
      'function one() {', '  return;', '}', 'function two() {', '  return;', '}',
    ].filter((_, index) => !missing.includes(index)).join('\n') + '\n';
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([1]));
    commit(config.repoRoot, 'x.ts', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    commit(cwd, 'x.ts', body([4]));
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).toContain('newer.txt');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body([4]).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker that deleted the same line in another file after the leader dropped its removal and restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'a.txt', 'shared text\n');
    commit(config.repoRoot, 'b.txt', 'shared text\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'a.txt', '');
    commit(config.repoRoot, 'a.txt', 'shared text\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'b.txt', '');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:a.txt`)).toBe('shared text');
    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:b.txt`)).toBe('');
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it('releases a worker that deleted the same line elsewhere in the file after the leader dropped its removal and restoration', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (one: string[], two: string[]): string => (
      ['one() {', ...one, '}', ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`), 'two() {', ...two, '}', ''].join('\n')
    );
    commit(config.repoRoot, 'x.ts', body(['return;'], ['return;']));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body([], ['return;']));
    commit(config.repoRoot, 'x.ts', body(['return;'], ['return;']));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'x.ts', body(['return;'], []));
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(git(config.repoRoot, 'show', `${config.leaderBranch}:x.ts`)).toBe(body(['return;'], []).trim());
    expect((await handle.drainAndStop()).unmerged).toEqual([]);
  });

  it.each([
    ['renamed the restored file', 'moved.ts', restoredText(), true],
    ['renamed and edited the restored file', 'moved.ts', restoredText('const line5 = 50;'), true],
    ['edited the restored file', 'x.ts', restoredText('const line5 = 50;'), true],
    ['removed a line of the restored file', 'x.ts', restoredText(''), true],
    ['deleted the restored file', undefined, '', false],
  ])('when the leader drops the deletion of a file and its restoration, handles a worker that %s', async (_name, target, mine, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    git(config.repoRoot, 'rm', '-q', 'x.ts');
    git(config.repoRoot, 'commit', '-m', 'Delete x');
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (target === undefined) git(cwd, 'rm', '-q', 'x.ts');
    else {
      if (target !== 'x.ts') git(cwd, 'mv', 'x.ts', target);
      writeFileSync(join(cwd, target), mine);
      git(cwd, 'add', '--', target);
    }
    git(cwd, 'commit', '-m', 'Change x');
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('x.ts')).toBe(!expected || target === 'x.ts');
    if (expected) expect(git(config.repoRoot, 'show', `${config.leaderBranch}:${target}`)).toBe(mine.trim());
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that renamed a dropped file in a merge commit and edited it later', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', 'const limit = 100;\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Remove config');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    writeFileSync(join(cwd, 'renamed.js'), 'const limit = 100;\n');
    git(cwd, 'add', 'renamed.js');
    git(cwd, 'commit', '-m', 'Merge the leader and keep the config');
    commit(cwd, 'renamed.js', `const limit = 250;\n${Array.from({ length: 12 }, (_, i) => `own work ${i}`).join('\n')}\n`);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('renamed.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each([
    ['kept an edited form of the dropped binary file', '\0\u0001\u0002\u0003', '\0\u0001\u0002\u0004', false],
    ['kept an edited form of a dropped file without words', '=====\n', '======\n', false],
    ['has its own text in a file of that name', '\0\u0001\u0002\u0003', 'own notes\n', true],
  ])('when the leader drops a file together with its removal, handles a worker that %s', async (_name, dropped, mine, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'asset.bin', dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'rm', '-q', 'asset.bin');
    git(config.repoRoot, 'commit', '-m', 'Remove the asset');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    writeFileSync(join(cwd, 'asset.bin'), mine);
    git(cwd, 'add', 'asset.bin');
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('asset.bin')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.skipIf(process.platform === 'win32').each([
    ['kept an edited link the leader added and removed', 'lib/v2', false],
    ['kept the link the leader added and removed', 'lib/v1', false],
  ])('when the leader drops a symlink together with its removal, handles a worker that %s', async (_name, target, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    const blob = (content: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: config.repoRoot, input: content, encoding: 'utf-8', stdio: 'pipe',
    }).trim();
    git(config.repoRoot, 'update-index', '--add', '--cacheinfo', `120000,${blob('lib/v1')},current`);
    git(config.repoRoot, 'commit', '-m', 'Add the link');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'update-index', '--force-remove', 'current');
    git(config.repoRoot, 'commit', '-m', 'Remove the link');
    git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    git(cwd, 'update-index', '--force-remove', 'current');
    git(cwd, 'update-index', '--add', '--cacheinfo', `120000,${blob(target)},current`);
    git(cwd, 'commit', '-m', 'Merge the leader');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('newer.txt')).toBe(expected);
    expect(leaderFiles().includes('current')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it.each([
    ['copied the restored link', false, 'lib/v1', true],
    ['renamed the restored link', true, 'lib/v1', true],
    ['copied the link and gave the copy another target', false, 'lib/v3', false],
    ['renamed the link and gave it another target', true, 'lib/v3', false],
  ] as Array<[string, boolean, string, boolean]>)('when the leader changed a symlink and restored it, handles a worker that %s', async (_name, renames, target, expected) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const link = (repo: string, path: string, to: string): void => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: to, encoding: 'utf-8', stdio: 'pipe' }).trim();
      git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
      git(repo, 'commit', '-m', `Point ${path} to ${to}`);
      git(repo, 'reset', '--hard');
    };
    link(config.repoRoot, 'current', 'lib/v1');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    link(config.repoRoot, 'current', 'lib/v2');
    link(config.repoRoot, 'current', 'lib/v1');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (renames) {
      git(cwd, 'mv', 'current', 'other');
      git(cwd, 'commit', '-m', 'Rename the link');
    } else link(cwd, 'other', 'lib/v1');
    if (target !== 'lib/v1') link(cwd, 'other', target);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('other')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that kept the rename of a dropped commit which the leader had undone', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    commit(config.repoRoot, 'x.ts', restoredText());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    for (const [from, to] of [['x.ts', 'dropped.ts'], ['dropped.ts', 'x.ts']]) {
      git(config.repoRoot, 'mv', from!, to!);
      git(config.repoRoot, 'commit', '-m', `Rename ${from}`);
    }
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'x.ts', 'dropped.ts');
    git(cwd, 'commit', '-m', 'Keep the rename');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('dropped.ts');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each([
    ['keeps an edited form of the dropped line in the renamed file', 250, 1, false],
    ['keeps an edited form there and edits the file it made again', 250, 2, false],
    ['has the restored line in both files', 1, 1, true],
    ['keeps an edited form there and renamed the file it made again', 250, 1, false, 'q.ts'],
    ['has the restored line in both files, the second one renamed as well', 1, 1, true, 'q.ts'],
  ] as Array<[string, number, number, boolean, string?]>)('handles a worker that renamed a file, made the old path again, and %s', async (_name, renamed, again, expected, movedTo) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const body = (limit: number, last = 'last'): string => [
      `const limit = ${limit};`, ...Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`), `const end = '${last}';`, '',
    ].join('\n');
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'x.ts', 'z.ts');
    commit(cwd, 'z.ts', body(renamed, 'mine'));
    commit(config.repoRoot, 'x.ts', body(1));
    git(cwd, 'merge', '--no-edit', '-X', 'ours', config.leaderBranch);
    commit(cwd, 'z.ts', body(renamed, 'mine again'));
    commit(cwd, 'x.ts', body(1, again === 1 ? 'last' : 'edited'));
    if (movedTo) {
      git(cwd, 'mv', 'x.ts', movedTo);
      git(cwd, 'commit', '-m', 'Rename the new file');
    }
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles().includes('z.ts')).toBe(expected);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(expected ? 0 : 1);
  });

  it('holds a worker that renamed a dropped file and edited its line', async () => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', 'const limit = 100;\n');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(cwd, 'mv', 'config.js', 'renamed.js');
    git(cwd, 'commit', '-m', 'Rename');
    commit(cwd, 'renamed.js', 'const limit = 250;\n');
    git(config.repoRoot, 'rm', '-q', 'config.js');
    git(config.repoRoot, 'commit', '-m', 'Delete');
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('renamed.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });

  it.each(['copied a dropped file', 'renamed a dropped file and copied it'])('holds a worker that %s and edited the line in the copy', async (how) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`);
    const body = (limit?: number): string => `${[...(limit === undefined ? [] : [`const limit = ${limit};`]), ...lines].join('\n')}\n`;
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'config.js', body(100));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (how.startsWith('renamed')) {
      git(cwd, 'mv', 'config.js', 'moved.js');
      git(cwd, 'commit', '-m', 'Move config');
    }
    writeFileSync(join(cwd, 'copied.js'), body(100));
    git(cwd, 'add', '--', 'copied.js');
    git(cwd, 'commit', '-m', 'Copy config');
    commit(cwd, 'copied.js', body(250));
    commit(config.repoRoot, 'config.js', body());
    git(cwd, 'merge', '--no-edit', config.leaderBranch);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);

    expect(leaderFiles()).not.toContain('newer.txt');
    expect(leaderFiles()).not.toContain('copied.js');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(1);
  });
});
