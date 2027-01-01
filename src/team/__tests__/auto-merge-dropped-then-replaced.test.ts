// The leader drops a list entry or an empty file, and the history of the worker tells whether it still has an edited form of it.
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const list = (...entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;

describe('dropped leader work in the history of a worker', () => {
  useDroppedCommitFixture();

  /**
   * The leader makes `path` from `before` (no file if undefined) into `dropped`, undoes that, and is reset to where it began. The worker
   * has the change, commits each of `edits`, merges the undo and resolves it to `kept`, and commits each of `later`.
   */
  async function run(path: string, before: string | undefined, dropped: string, edits: string[], kept: string | undefined, later: string[]) {
    const cwd = fixture.workers[0]!.worktreePath;
    if (before !== undefined) commit(config.repoRoot, path, before);
    else commit(config.repoRoot, 'other.txt', 'other\n');
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, path, dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    if (before !== undefined) commit(config.repoRoot, path, before);
    else {
      git(config.repoRoot, 'rm', '-q', path);
      git(config.repoRoot, 'commit', '-m', 'Remove it');
    }
    for (const edit of edits) commit(cwd, path, edit);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker resolves it below.
    }
    if (kept === undefined) git(cwd, 'rm', '-qf', '--ignore-unmatch', '--', path);
    else {
      writeFileSync(join(cwd, path), kept);
      git(cwd, 'add', '-A', '.');
    }
    git(cwd, 'commit', '-m', 'Merge the leader');
    for (const text of later) commit(cwd, path, text);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  it.each([
    ['a setting that it edited twice', list(), list('mode: fast'), [list('mode: medium'), list('mode: slow')], list('mode: slow'), []],
    ['a setting that it turned into a comment and set again', list(), list('mode: fast'), [list('# mode: fast'), list('mode: slow')], list('mode: slow'), []],
    ['a setting that it edited while it added one above', list(), list('mode: fast'), [list('size: big', 'mode: slow')], list('size: big', 'mode: slow'), []],
    ['an entry that it edited twice', list(), list('- fast'), [list('- medium'), list('- slow')], list('- slow'), []],
    ['an entry of a JSON array', list(), list('  "fast",'), [list('  "slow",')], list('  "slow",'), []],
    ['an entry of a JSON array that got a comment', list(), list('  "fast",'), [list('  "slow", // rationale')], list('  "slow", // rationale'), []],
    ['an entry with a comment before its comma', list(), list('  "fast" /* a */,'), [list('  "slow" /* b */,')], list('  "slow" /* b */,'), []],
    ['a bare entry that got a comment', list(), list('  fast,'), [list('  slow, # rationale')], list('  slow, # rationale'), []],
    ['a number in a JSON array', list(), list('  100,'), [list('  250,')], list('  250,'), []],
    ['a bare entry of a list', list(), list('  fast,'), [list('  slow,')], list('  slow,'), []],
    ['the last entry, which got a comma for a new one', list('  "a",'), list('  "a",', '  "fast"'), [list('  "a",', '  "slow"')],
      list('  "a",', '  "slow"'), [list('  "a",', '  "slow",', '  "mine"')]],
    ['an entry below own new lines', list(), list('- fast'), [list('- own one', '- own two', '- fast'), list('- own one', '- own two', '- slow')],
      list('- own one', '- own two', '- slow'), []],
    ['an entry that it edited while it added one below', list(), list('- fast'), [list('- slow', '- own')], list('- slow', '- own'), []],
    ['an entry that it edited while it added one above', list(), list('- fast'), [list('- own', '- slow')], list('- own', '- slow'), []],
    ['an entry that it edited while it added a comment', list(), list('- fast'), [list('# why', '- slow')], list('# why', '- slow'), []],
    ['a JSON entry that it edited while it added one', list(), list('  "fast",'), [list('  "slow",', '  "own",')], list('  "slow",', '  "own",'), []],
    ['an entry that it edited while it removed the one above', list('- keep'), list('- keep', '- fast'), [list('- slow')], list('- slow'), []],
    ['a dropped entry that it edited with another one and then removed that one', list('- keep'), list('- fast', '- keep'),
      [list('- own', '- slow'), list('- slow')], list('- slow'), []],
    ['a final boolean in a JSON array', list(), list('  true'), [list('  false')], list('  false'), []],
    ['a final null in a JSON array', list(), list('  null'), [list('  "slow"')], list('  "slow"'), []],
    ['a final bare entry of a list', list(), list('  fast'), [list('  slow')], list('  slow'), []],
    ['an array in a JSON array', list(), list('  [1, 2],'), [list('  [3, 4],')], list('  [3, 4],'), []],
    ['an object in a JSON array', list(), list('  { "a": 1 },'), [list('  { "b": 2 },')], list('  { "b": 2 },'), []],
    ['an empty file that it filled', undefined, '', ['own text\n'], 'own text\n', []],
  ] as Array<[string, string | undefined, string, string[], string | undefined, string[]]>)(
    'holds a worker that still has %s', async (_name, ...args) => {
      expect(await run('data.txt', ...args)).toBe('held');
    },
  );

  it.each([
    ['edited an equal entry elsewhere, and wrote its own entry after the undo', list('- keep', '- fast'), list('- fast', '- keep', '- fast'),
      [], list('- keep', '- fast'), [list('- keep', '- slow'), list('- slow', '- keep', '- slow')]],
    ['set the same name itself after the undo', list(), list('mode: fast'), [], list(), [list('mode: slow')]],
    ['wrote its own JSON entry after the undo', list(), list('  "fast",'), [], list(), [list('  "slow",')]],
    ['replaced the entry with a comment, and wrote two of its own later', list(), list('- fast'), [list('# note')], list('# note'),
      [list('# note', '- slow', '- own')]],
    ['wrote its own JSON entry with a comment after the undo', list(), list('  "fast",'), [], list(), [list('  "slow", // mine')]],
    ['wrote two entries of its own after the undo', list(), list('- fast'), [], list(), [list('- slow', '- own')]],
    ['wrote its own final boolean after the undo', list(), list('  true'), [], list(), [list('  false')]],
    ['made its own file after the undo of an empty one', undefined, '', ['own text\n'], undefined, ['own text\n']],
  ] as Array<[string, string | undefined, string, string[], string | undefined, string[]]>)(
    'merges a worker that %s', async (_name, ...args) => {
      expect(await run('data.txt', ...args)).toBe('merged');
    },
  );

  it.each([
    ['holds a worker that has it only as a renamed copy', true],
    ['merges a worker that made the copied file itself', false],
  ])('after the leader dropped an empty file, %s', async (_name, inherited) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'data.txt', '');
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(config.repoRoot, 'rm', '-q', 'data.txt');
    git(config.repoRoot, 'commit', '-m', 'Remove it');
    if (!inherited) {
      git(cwd, 'merge', '--ff-only', config.leaderBranch);
      commit(cwd, 'other.txt', 'other work\n');
    }
    commit(cwd, 'data.txt', 'own text\n');
    commit(cwd, 'copy.txt', 'own text\n');
    git(cwd, 'rm', '-q', 'data.txt');
    git(cwd, 'commit', '-m', 'Keep the copy');
    git(cwd, 'mv', 'copy.txt', 'renamed.txt');
    git(cwd, 'commit', '-m', 'Rename the copy');
    if (inherited) git(cwd, 'merge', '--no-edit', config.leaderBranch);
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes('renamed.txt')).toBe(!inherited);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(inherited ? 1 : 0);
  });
});
