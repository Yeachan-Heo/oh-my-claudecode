// A held worker writes its branch anew: with a call split over two lines, or with a file of its own that only comes back in a later commit.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const listOf = (entries: string[]): string => `first line of the file\n${entries.map((entry) => `${entry}\n`).join('')}last line of the file\n`;
const list = (...entries: string[]): string => listOf(entries);
type Files = Record<string, string | null>;

const write = (cwd: string, files: Files): void => {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) rmSync(join(cwd, path), { force: true });
    else {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
  }
  git(cwd, 'add', '-A', '--', ...Object.keys(files));
  git(cwd, 'commit', '--allow-empty', '-m', 'Write files');
};

/** The leader drops its call, and the worker is held with `kept`. It then goes back to the start and makes these commits. */
async function rewrite(start_: Files, kept: Files, commits: Files[], leaderToo: Files = {}): Promise<'held' | 'merged'> {
  const root = config.repoRoot;
  const cwd = fixture.workers[0]!.worktreePath;
  write(root, { 'data.txt': list(), ...start_ });
  const base = git(root, 'rev-parse', 'HEAD');
  git(cwd, 'reset', '--hard', base);
  const handle = await start(base);
  write(root, { 'data.txt': list('enableFast();'), ...leaderToo });
  git(cwd, 'merge', '--ff-only', config.leaderBranch);
  write(cwd, kept);
  git(root, 'reset', '--hard', base);
  commit(cwd, 'before.txt', 'work from before the rewrite\n');
  await poll(handle);
  expect(leaderFiles()).not.toContain('before.txt');
  git(root, 'reflog', 'expire', '--expire=all', '--all');

  git(cwd, 'reset', '--hard', base);
  for (const files of commits) write(cwd, files);
  commit(cwd, 'newer.txt', 'newer work\n');
  await poll(handle);
  const merged = leaderFiles().includes('newer.txt');
  expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
  return merged ? 'merged' : 'held';
}

describe('a held worker that writes its branch anew', () => {
  useDroppedCommitFixture();

  it.each<[string, string[], string[], 'held' | 'merged']>([
    ['a constructor over two lines', ['new', 'Slow;'], ['new', 'Slow;'], 'held'],
    ['one behind another word', ['await new', 'Slow;'], ['await new', 'Slow;'], 'held'],
    ['a call behind a comment', ['await /* now */ enableSlow();'], ['await /* now */ enableSlow();'], 'held'],
    ['a call without the comment that it had', ['await /* now */ enableSlow();'], ['await enableSlow();'], 'held'],
    ['its own line in place of a call behind a comment', ['await /* now */ enableSlow();'], ['const limit = 1;'], 'merged'],
    ['one on a single line', ['new Slow;'], ['new Slow;'], 'held'],
    // An edited call that is edited again is still the one of the leader, on one line or on two.
    ['one on a single line, edited again', ['new Slow;'], ['new Other;'], 'held'],
    ['one over two lines, edited again', ['new', 'Slow;'], ['new', 'Other;'], 'held'],
    ['neither line of it', ['new', 'Slow;'], [], 'merged'],
    ['both lines apart', ['new', 'Slow;'], ['new', 'Map();', 'Slow;'], 'merged'],
  ])('squashed with %s', async (_name, before, after, result) => {
    expect(await rewrite({}, { 'data.txt': list(...before) }, [{ 'data.txt': list(...after) }])).toBe(result);
  }, 60_000);

  it('squashed with a constructor over two lines in another file', async () => {
    expect(await rewrite({}, { 'data.txt': list('new', 'Slow;') }, [{ 'moved.txt': list('new', 'Slow;') }])).toBe('held');
  }, 60_000);

  const OWN = Array.from({ length: 8 }, (_, i) => `own line ${i} of the worker\n`).join('');
  const call = (...calls: string[]): Files => ({ 'data.txt': list(...calls) });
  it.each(['own.txt', 'a folder/größe "x".txt'].flatMap((path) => ([
    [path, 'took the call out and wrote its own before', [call('enableSlow();'), call(), call('enableSlower();'), { [path]: OWN }], 'merged'],
    [path, 'took the call out before', [call('enableSlow();'), call(), { [path]: OWN }], 'merged'],
    [path, 'kept the call before', [call('enableSlow();'), call('enableSlower();'), { [path]: OWN }], 'held'],
    [path, 'had the file all the time and took the call out', [{ ...call('enableSlow();'), [path]: OWN }, call(), call('enableSlower();')], 'merged'],
  ] as Array<[string, string, Files[], 'held' | 'merged']>)))('whose file %j comes back last, and that %s', async (path, _name, commits, result) => {
    expect(await rewrite({}, { ...call('enableSlow();'), [path]: OWN }, commits)).toBe(result);
  }, 60_000);

  const OWN_LINES = OWN.trim().split('\n');
  it.each<[string, string[][], 'held' | 'merged', string[]?]>([
    ['took the call out and wrote its own before', [['enableSlow();'], [], ['ownIndependent();'], ['ownIndependent();', ...OWN_LINES]], 'merged'],
    ['took the call out before', [['enableSlow();'], [], OWN_LINES], 'merged'],
    ['took the call out with the lines above it', [[...OWN_LINES, 'enableSlow();'], OWN_LINES, ['ownIndependent();', ...OWN_LINES]], 'merged', [...OWN_LINES, 'enableSlow();']],
    ['brought its lines back in two parts', [['enableSlow();'], [], ['ownIndependent();', ...OWN_LINES.slice(0, 4)], ['ownIndependent();', ...OWN_LINES]], 'merged'],
    ['kept the call', [['enableSlow();'], ['enableSlow();', ...OWN_LINES]], 'held'],
    ['edited the call before', [['enableSlow();'], ['enableSlower();'], ['enableSlower();', ...OWN_LINES]], 'held'],
    ['edited the call from the start', [['enableSlower();'], ['enableSlower();', ...OWN_LINES]], 'held'],
    ['edited the call with the lines', [['first own line'], ['enableSlower();', ...OWN_LINES]], 'held'],
    ['brought the call back with the lines', [['first own line'], ['enableSlow();', ...OWN_LINES]], 'held'],
    ['brought the call back after the lines', [OWN_LINES, ['enableSlower();', ...OWN_LINES]], 'held'],
    ['took the call out, wrote its own and brought the call back with the lines', [['enableSlow();'], [], ['ownIndependent();'], ['enableSlow();', 'ownIndependent();', ...OWN_LINES]], 'held'],
    ['had its own lines first and then only the call', [OWN_LINES, ['enableSlow();']], 'held'],
    ['had its own line first and then only the call', [['ownIndependent();'], ['enableSlow();']], 'held', ['enableSlow();', 'ownIndependent();']],
    ['had its own line first, then only the call, and edited that', [['ownIndependent();'], ['enableSlow();'], ['enableSlower();']], 'held', ['enableSlow();', 'ownIndependent();']],
    ['had its own line first, then only the call, and took that out', [['ownIndependent();'], ['enableSlow();'], [], ['enableSlower();']], 'merged', ['enableSlow();', 'ownIndependent();']],
    ['had only the call first and then its own line', [['enableSlow();'], OWN_LINES], 'merged'],
    ['took the call out and brought it back with the lines', [['enableSlow();'], [], ['enableSlow();', ...OWN_LINES]], 'held'],
  ])('whose own lines in the file of the call come back last, and that %s', async (_name, commits, result, kept = ['enableSlow();', ...OWN_LINES]) => {
    expect(await rewrite({}, call(...kept), commits.map((lines) => call(...lines)))).toBe(result);
  }, 60_000);

  it('whose own removal of lines in the file of the call comes back last, after it took the call out', async () => {
    const old = OWN_LINES.map((line) => `old ${line}`);
    const file = (...lines: string[]): Files => ({ 'data.txt': list(...lines) });
    expect(await rewrite(file(...old), file('enableSlow();'), [
      file('enableSlow();', ...old), file(...old), file('ownIndependent();', ...old), file('ownIndependent();'),
    ], file('enableFast();', ...old))).toBe('merged');
  }, 60_000);

  // More lines than a call can have arguments.
  const MANY = Array.from({ length: 200_000 }, (_, i) => `own ${i}`);
  const big = (...parts: string[][]): Files => ({ 'data.txt': listOf(parts.flat()) });

  it('whose very many own lines in the file of the call come back in two parts, after it took the call out', async () => {
    expect(await rewrite({}, big(['enableSlow();'], MANY), [
      big(['enableSlow();']), big(), big(['ownIndependent();'], MANY.slice(0, 150_000)), big(['ownIndependent();'], MANY),
    ])).toBe('merged');
  }, 180_000);

  it('whose own removal of very many lines in the file of the call comes back last, after it took the call out', async () => {
    expect(await rewrite(big(MANY), big(['enableSlow();']), [
      big(['enableSlow();'], MANY), big(MANY), big(['ownIndependent();'], MANY), big(['ownIndependent();']),
    ], big(['enableFast();'], MANY))).toBe('merged');
  }, 180_000);

  it('whose own removal of a file comes back last, after it took the call out', async () => {
    expect(await rewrite({ 'old.txt': OWN }, { ...call('enableSlow();'), 'old.txt': null }, [call('enableSlow();'), call(), call('enableSlower();'), { 'old.txt': null }])).toBe('merged');
  }, 60_000);

  it('is held for a second dropped file that comes back last', async () => {
    const other = (line: string): Files => ({ 'other.txt': list(line) });
    expect(await rewrite({ 'other.txt': list() }, { ...call('enableSlow();'), ...other('openSlow();') }, [
      call('enableSlow();'), call(), call('enableSlower();'), other('openSlow();'),
    ], other('openFast();'))).toBe('held');
  }, 60_000);
});
