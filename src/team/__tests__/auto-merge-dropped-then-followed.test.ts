// The leader drops lines and their removal. The worker had changed, moved or copied one of them before it took the removal.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commit, config, fixture, git, leaderFiles, poll, start, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

const far = Array.from({ length: 24 }, (_, i) => `const value${i} = ${i};`);
const text = (...lines: string[]): string => `${lines.join('\n')}\n`;
/** The content of each file, or null to delete it. */
type Files = Record<string, string | null>;

describe('dropped leader lines that the worker changed in several steps', () => {
  useDroppedCommitFixture();

  /**
   * The leader makes x.ts from `before` into `dropped`, undoes that, and is reset. The worker has the change, commits each of `edits`,
   * merges the undo with x.ts as `kept`, and commits each of `later`.
   */
  async function run({ before, dropped, edits, kept, later = [] }: { before: string; dropped: string; edits: Files[]; kept: string; later?: Files[] }): Promise<string> {
    const cwd = fixture.workers[0]!.worktreePath;
    const commitAll = (files: Files): void => {
      for (const [path, content] of Object.entries(files)) {
        if (content === null) unlinkSync(join(cwd, path));
        else writeFileSync(join(cwd, path), content);
      }
      git(cwd, 'add', '-A', '.');
      git(cwd, 'commit', '-q', '--allow-empty', '-m', 'Change files');
    };
    commit(config.repoRoot, 'x.ts', before);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    commit(config.repoRoot, 'x.ts', dropped);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    commit(config.repoRoot, 'x.ts', before);
    edits.forEach(commitAll);
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker resolves it below.
    }
    writeFileSync(join(cwd, 'x.ts'), kept);
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--allow-empty', '-m', 'Merge the leader');
    later.forEach(commitAll);
    commit(cwd, 'newer.txt', 'newer work\n');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    const merged = leaderFiles().includes('newer.txt');
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merged ? 0 : 1);
    return merged ? 'merged' : 'held';
  }

  const block = (second: string): string => text('first();', 'const leaderFirst = items[0];', second, 'const leaderThird = items[9];', 'last();');
  const plain = text('first();', 'last();');
  const list = (...entries: string[]): string => text('const modes = [', ...entries, '];');
  const yaml = (...blank: string[]): string => text('text: |', '  first', ...blank, '  second');
  const own = (line: string): string => text('export function own(items: number[]) {', `  ${line}`, '}');

  it.each([
    ['edited a line and then copied it to another file', {
      before: plain, dropped: block('const leaderSecond = items[1];'), kept: plain,
      edits: [{ 'x.ts': block('const leaderSecond = items[2];') }, { 'own.ts': own('const leaderSecond = items[2];') }],
    }],
    ['edited a line twice, copied it and edited the copy', {
      before: plain, dropped: block('const leaderSecond = items[1];'), kept: plain,
      edits: [{ 'x.ts': block('const leaderSecond = items[2];') }, { 'x.ts': block('const leaderSecond = items[3];') },
        { 'own.ts': own('const leaderSecond = items[3];') }, { 'own.ts': own('const leaderSecond = items[4];') }],
    }],
    ['moved a separator to another place and then changed it', {
      before: text('first', ...far, 'last'), dropped: text('first', '===', ...far, 'last'), kept: text('first', ...far, '---', 'last'),
      edits: [{ 'x.ts': text('first', ...far, '===', 'last') }, { 'x.ts': text('first', ...far, '---', 'last') }],
    }],
    ['moved a separator, had other signs in its old place for a while, and then changed it', {
      before: text('first', ...far, 'last'), dropped: text('first', '===', ...far, 'last'), kept: text('first', ...far, '---', 'last'),
      edits: [{ 'x.ts': text('first', '~~', 'own text', ...far, '===', 'last') }, { 'x.ts': text('first', ...far, '---', 'last') }],
    }],
    ['changed the spaces of a line of only spaces and then the next line', {
      before: yaml(), dropped: yaml('  '), kept: text('text: |', '  first', '    ', '  edited'),
      edits: [{ 'x.ts': yaml('    ') }, { 'x.ts': text('text: |', '  first', '    ', '  edited') }],
    }],
    ['replaced an entry with a call', {
      before: list('  "safe",'), dropped: list('  "safe",', '  "fast",'), kept: list('  "safe",', '  slowMode(),'),
      edits: [{ 'x.ts': list('  "safe",', '  slowMode(),') }],
    }],
    ['replaced the last entry with a call without a comma', {
      before: list(), dropped: list('  "fast"'), kept: list('  slowMode()'), edits: [{ 'x.ts': list('  slowMode()') }],
    }],
    ['replaced an entry with a call and then with another one', {
      before: list('  "safe",'), dropped: list('  "safe",', '  "fast",'), kept: list('  "safe",', '  other.mode(1),'),
      edits: [{ 'x.ts': list('  "safe",', '  slowMode(),') }, { 'x.ts': list('  "safe",', '  other.mode(1),') }],
    }],
    ['replaced a call with a declaration and another call in one line', {
      before: plain, dropped: text('first();', 'enableFast();', 'last();'), kept: text('first();', 'function noop() {} enableSlow();', 'last();'),
      edits: [{ 'x.ts': text('first();', 'function noop() {} enableSlow();', 'last();') }],
    }],
    ['replaced a call with a tagged template', {
      before: plain, dropped: text('first();', 'enableFast();', 'last();'), kept: text('first();', 'enableSlow`slow`;', 'last();'),
      edits: [{ 'x.ts': text('first();', 'enableSlow`slow`;', 'last();') }],
    }],
  ] as Array<[string, Parameters<typeof run>[0]]>)('holds a worker that %s', async (_name, steps) => {
    expect(await run(steps)).toBe('held');
  });

  it.each([
    ['a line like the edited one in another file', {
      before: plain, dropped: block('const leaderSecond = items[1];'), kept: plain,
      edits: [{ 'x.ts': block('const leaderSecond = items[2];') }], later: [{ 'own.ts': own('const leaderSecond = items[2];') }],
    }],
    ['a separator in another place', {
      before: text('first', ...far, 'last'), dropped: text('first', '===', ...far, 'last'), kept: text('first', ...far, 'last'),
      edits: [{ 'own.txt': 'own\n' }], later: [{ 'x.ts': text('first', ...far, '===', 'last') }, { 'x.ts': text('first', ...far, '---', 'last') }],
    }],
    ['a line with other spaces', {
      before: yaml(), dropped: yaml('  '), kept: yaml(), edits: [{ 'own.txt': 'own\n' }], later: [{ 'x.ts': yaml('    ') }],
    }],
    ['a call in the list', {
      before: list('  "safe",'), dropped: list('  "safe",', '  "fast",'), kept: list('  "safe",'),
      edits: [{ 'own.txt': 'own\n' }], later: [{ 'x.ts': list('  "safe",', '  slowMode(),') }],
    }],
    ['a tagged template', {
      before: plain, dropped: text('first();', 'enableFast();', 'last();'), kept: plain,
      edits: [{ 'own.txt': 'own\n' }], later: [{ 'x.ts': text('first();', 'enableSlow`slow`;', 'last();') }],
    }],
  ] as Array<[string, Parameters<typeof run>[0]]>)('releases a worker that took the removal and then wrote %s', async (_name, steps) => {
    expect(await run(steps)).toBe('merged');
  });

  it.each([
    'enableSlow `slow`;', 'enableSlow `slow`', 'enableSlow<Mode> `slow`;', 'modes.slow `a ${b} c`;', 'await slow `slow`;', 'const mode = slow `slow`',
    'run(first, slow `slow`);', 'slow `slow`.start();', 'enableSlow `', 'const text = `first`; enableSlow `slow`;',
    `enableSlow \`slow\`; // ${'long '.repeat(120)}`, `const text = "${'long '.repeat(120)}"; enableSlow \`slow\`;`,
  ])('holds a worker that replaced a call with the tagged template %s', async (line) => {
    const kept = text('first();', line, 'last();');
    expect(await run({ before: plain, dropped: text('first();', 'enableFast();', 'last();'), edits: [{ 'x.ts': kept }], kept })).toBe('held');
  });

  it.each([
    'Use the `slow` mode.', 'the end`;', 'Run `slow`.', 'Run `slow` now.', 'run `slow`', 'See the docs (see `slow`) first.', 'First `slow`, then `fast`.',
    'Note: use `slow`', 'The option enableSlow `slow` is new.', 'Set `fast`, and `slow`; each one works.', `Use the \`slow\` mode. ${'Long text. '.repeat(60)}`,
  ])('releases a worker that replaced a call with the text %s', async (line) => {
    const kept = text('first();', line, 'last();');
    expect(await run({ before: plain, dropped: text('first();', 'enableFast();', 'last();'), edits: [{ 'x.ts': kept }], kept })).toBe('merged');
  });

  it.each([
    ['holds a worker that emptied', 'y.ts', true],
    ['holds a worker that renamed and emptied', 'z.ts', true],
    ['releases a worker that took the removal and then made an empty file in place of', 'y.ts', false],
  ])('%s a file that the leader added and removed', async (_name, name, keeps) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const base = fixture.getBranchSha(config.leaderBranch);
    git(cwd, 'reset', '--hard', base);
    const handle = await start(base);
    commit(config.repoRoot, 'y.ts', text(...far));
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    git(config.repoRoot, 'rm', '-q', 'y.ts');
    git(config.repoRoot, 'commit', '-m', 'Remove the file');
    if (keeps) {
      if (name !== 'y.ts') {
        git(cwd, 'mv', 'y.ts', name);
        git(cwd, 'commit', '-m', 'Rename the file');
      }
      commit(cwd, name, '');
    }
    try {
      git(cwd, 'merge', '--no-commit', '--no-ff', config.leaderBranch);
    } catch {
      // A conflict: the worker resolves it below.
    }
    if (keeps) writeFileSync(join(cwd, name), '');
    git(cwd, 'add', '-A', '.');
    git(cwd, 'commit', '--allow-empty', '-m', 'Merge the leader');
    if (!keeps) commit(cwd, name, '');
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes(name)).toBe(!keeps);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(keeps ? 1 : 0);
  });

  const second = (index: number): string => `const leaderSecond = items[${index}];`;
  const late = (name: string, line: string): string => text(`export const ${name} = (items: number[]) => {`, ...far, `  ${line}`, '};');
  const copiedFirst = { before: plain, dropped: block(second(1)), kept: plain };

  it.each([
    ['edited a copy, took the removal and then moved the edited line to a third file', {
      ...copiedFirst, edits: [{ 'own.ts': own(second(1)) }, { 'own.ts': own(second(2)) }],
      later: [{ 'final.ts': late('final', second(2)) }, { 'own.ts': null }],
    }],
    ['moved the line of its edited copy to another file in one commit', {
      ...copiedFirst, edits: [{ 'own.ts': own(second(1)) }, { 'own.ts': own(second(2)) }],
      later: [{ 'final.ts': late('final', second(2)), 'own.ts': null }],
    }],
    ['copied a line on after the removal and edited only the last copy', {
      ...copiedFirst, edits: [{ 'own.ts': own(second(1)) }],
      later: [{ 'final.ts': late('final', second(1)) }, { 'own.ts': null }, { 'final.ts': late('final', second(2)) }],
    }],
    ['edited a line in each of three copies', {
      ...copiedFirst, edits: [{ 'own.ts': own(second(1)) }, { 'own.ts': own(second(2)) }],
      later: [{ 'next.ts': late('next', second(2)) }, { 'own.ts': null }, { 'next.ts': late('next', second(3)) },
        { 'final.ts': text('// final', late('final', second(3))) }, { 'next.ts': null }, { 'final.ts': text('// final', late('final', second(4))) }],
    }],
  ] as Array<[string, Parameters<typeof run>[0]]>)('holds a worker that %s', async (_name, steps) => {
    expect(await run(steps)).toBe('held');
  });

  it.each([
    ['deleted its edited copy and then wrote the same line elsewhere', {
      ...copiedFirst, edits: [{ 'own.ts': own(second(1)) }, { 'own.ts': own(second(2)) }],
      later: [{ 'own.ts': null }, { 'final.ts': late('final', second(2)) }],
    }],
    ['changed its copy into a line that the leader has and then wrote that line elsewhere', {
      before: text('first();', second(0), 'last();'), dropped: text('first();', second(0), second(1), 'last();'), kept: text('first();', second(0), 'last();'),
      edits: [{ 'own.ts': own(second(1)) }, { 'own.ts': own(second(0)) }],
      later: [{ 'final.ts': late('final', second(0)) }, { 'own.ts': null }],
    }],
    ['made its copied setting the value of another one and then wrote that elsewhere', {
      before: plain, dropped: text('first();', 'leaderMode: fast', 'last();'), kept: plain,
      edits: [{ 'own.yaml': text('own:', '  leaderMode: fast') }, { 'own.yaml': text('own:', '  workerKey: leaderMode') }],
      later: [{ 'final.yaml': text('final:', ...far, '  workerKey: leaderMode') }, { 'own.yaml': null }],
    }],
  ] as Array<[string, Parameters<typeof run>[0]]>)('releases a worker that %s', async (_name, steps) => {
    expect(await run(steps)).toBe('merged');
  });

  it.each([
    ['handlers["slow"]();', 'held'],
    ['this.handlers[names[0]]?.();', 'held'],
    ['(slow ?? fallback)();', 'held'],
    ['enableSlow<() => void>();', 'held'],
    ['enableSlow<(done: (code: number) => void) => void>();', 'held'],
    ['await (0, modes.slow)();', 'held'],
    ['handlers["slow"]`now`;', 'held'],
    ['await import("./slow.js");', 'held'],
    ['new Slow;', 'held'],
    ['new Slow', 'held'],
    ['await new modes.Slow // now', 'held'],
    ['ready && new Slow', 'held'],
    ['export default new Slow<Mode>', 'held'],
    ['ready ? new Slow : undefined', 'held'],
    ['await enableSlow ();', 'held'],
    ['return await modes?.enableSlow (1);', 'held'],
    ['ready && enableSlow (1);', 'held'],
    ['ready ? enableSlow (1) : undefined', 'held'],
    ['if (ready) enableSlow (1);', 'held'],
    ['} else enableSlow (1);', 'held'],
    ['start: enableSlow (),', 'held'],
    ['await enableSlow<Mode> (1);', 'held'],
    ['handlers["slow"] (1);', 'held'],
    ['await this.handlers[names[0]].run (1);', 'held'],
    ['run (handlers.slow, modes[0] ());', 'held'],
    ['ready && handlers["slow"]?. (1);', 'held'],
    ['enableSlow! (1);', 'held'],
    ['await enableSlow<() => void> (1);', 'held'],
    ['(slow ?? fallback) (1);', 'held'],
    ['await import ("./slow.js");', 'held'],
    ['- the value modes[0] (slow)', 'merged'],
    ['- [x] (slow)', 'merged'],
    ['import (', 'merged'],
    [`new Slow; // ${'now '.repeat(150)}`, 'held'],
    [`/* ${'now '.repeat(150)} */ new Slow;`, 'held'],
    [`await enableSlow   (1); // ${'now '.repeat(150)}`, 'held'],
    [`- ${'use the other mode and '.repeat(30)}a new mode`, 'merged'],
    ['return (1);', 'merged'],
    ['} catch (error) {', 'merged'],
    ['- use the other mode (slow)', 'merged'],
    ['Q & A: the other mode (slow)', 'merged'],
    ['[other mode (slow)](slow.md)', 'merged'],
    ['new slow mode', 'merged'],
    ['- something new', 'merged'],
    ['/* use slow mode */ enableSlow();', 'held'],
    ['if (url === "https://example.com") enableSlow();', 'held'],
    ["if (mark === ' # ') enableSlow();", 'held'],
    ['if (mark === `/* \\` slow`) enableSlow();', 'held'],
    ['if (/^https?:\\/\\//.test(url)) enableSlow();', 'held'],
    ['if (ready) /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['} else if (isReady(mode, next())) /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['if (mark === ")") /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['else /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['case /https?:\\/\\//.test(url) && enableSlow():', 'held'],
    ['if (ready) mode = (all) / 2; // see slow()', 'merged'],
    ['if (ready) return 1; // see slow()', 'merged'],
    ['const flag = 1 + /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1 - /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 2 * /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 2 ** /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 4 / /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 5 % /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1 << /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 8 >>> /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1 < /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1 > /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 6 ^ /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = ~ /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = key in /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = url instanceof /https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1+/https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['const flag = 1-/https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ...['1*', 'count *', '2**', 'width*', 'sizes[0]*', 'size()*', '1<', '1<<', '8>', '8>>>', '4/ ', '~', '1*~'].map((before): [string, 'held'] => (
      [`const flag = ${before}/https?:\\/\\//.test(url) && enableSlow();`, 'held']
    )),
    ['1*/https?:\\/\\//.test(url) && enableSlow();', 'held'],
    ['1*/https?:\\/\\//g.source.length && enableSlow();', 'held'],
    ['1*/https?:\\/\\//["test"](url) && enableSlow();', 'held'],
    ['an older note */ ready = true; // enableSlow();', 'merged'],
    ['const flag = total*/* rate */ready; // enableSlow();', 'merged'],
    ['for (const part of /https?:\\/\\//[Symbol.split](url)) enableSlow();', 'held'],
    ['const mode = count++ / 2; // see slow()', 'merged'],
    ['const mode = count-- / 2; // see slow()', 'merged'],
    ['const mode = (all + rest) / 2; // see slow()', 'merged'],
    ['const mode = all * rest / 2; // see slow()', 'merged'],
    ['yield* enableSlow (1);', 'held'],
    ['const handles = [enableSlow (1)];', 'held'],
    ['const all = { first, ...modes.slow (1) };', 'held'],
    ['total = first + slow (1);', 'held'],
    ['- first, slow (the old one)', 'merged'],
    ['yield * enableSlow (1);', 'held'],
    ['const mode = yield* modes.slow (1);', 'held'],
    ['yield* slow `slow`;', 'held'],
    ['yield* new Slow;', 'held'],
    [`yield* enableSlow (1); // ${'now '.repeat(150)}`, 'held'],
    ['/* what they yield */ enableSlow();', 'held'],
    ['<a>https://example.com</a> {enableSlow()}', 'held'],
    ['/* use slow() mode */', 'merged'],
    ['return 1; // it\'s not "slow", see slow()', 'merged'],
    ['return "https://example.com"; // see slow()', 'merged'],
    ['return 1; # don\'t use slow()', 'merged'],
    ['See [slow](docs/slow.md).', 'merged'],
    ['Set `modes[0]` to slow.', 'merged'],
    ['import slow from "./slow.js";', 'merged'],
  ])('with `%s` in place of a dropped call, a worker is %s', async (line, result) => {
    const edited = text('first();', line, 'last();');
    expect(await run({
      before: plain, dropped: text('first();', 'enableFast();', 'last();'), kept: edited, edits: [{ 'x.ts': edited }],
    })).toBe(result);
  });

  it.each([
    ['a list entry', '- fast', '- slow'],
    ['a one-letter YAML list entry', '- x', '- y'],
    ['a text in a list', '"fast",', '"slow",'],
    ['a call', 'run();', 'go();'],
    ['a call with a one-letter name', 'f();', 'enableSlow();'],
    ['a call with a one-letter name and a number', 'g(1);', 'enableSlow();'],
    ['a setting', 'fast: 1', 'fast: 2'],
    ['a heading', '# Fast', '# Slow'],
  ])('holds a worker that copied %s of a few characters and edited the copy', async (_name, line, edited) => {
    expect(await run({
      before: plain, dropped: text('first();', line, 'other one', 'last();'), kept: plain,
      edits: [{ 'own.txt': text('own one', line, 'own two') }, { 'own.txt': text('own one', edited, 'own two') }],
    })).toBe('held');
  });

  it.each(['done', 'end', '</ul>', '<ul>', 'return 1'])('releases a worker that has `%s` in a file of its own', async (line) => {
    expect(await run({
      before: plain, dropped: text('first();', line, 'other one', 'last();'), kept: plain, edits: [{ 'own.txt': text('own one', line, 'own two') }],
    })).toBe('merged');
  });

  it.each([
    ['enableFast();', 'f();', 'held'],
    ['enableFast();', 'g(1);', 'held'],
    ['f();', 'enableSlow();', 'held'],
    ['g(1);', 'enableSlow();', 'held'],
    ['f();', 'g(1);', 'held'],
    ['# Fast', '# B', 'held'],
    ['enableFast();', 'return 1;', 'merged'],
    ['enableFast();', '}', 'merged'],
  ])('when the leader drops `%s` and the worker has `%s` in its place, the worker is %s', async (line, other, result) => {
    const edited = text('first();', other, 'last();');
    expect(await run({ before: plain, dropped: text('first();', line, 'last();'), kept: edited, edits: [{ 'x.ts': edited }] })).toBe(result);
  });

  it.each([
    [';;', ';;;', 'held'],
    ['--', '~~', 'held'],
    ['}', '}}', 'held'],
    ['}', '});', 'merged'],
  ])('when the leader drops `%s` and the worker has `%s` there and changed the next line too, the worker is %s', async (line, other, result) => {
    const edited = text('first:', other, 'next: changed', 'last:');
    expect(await run({
      before: text('first:', 'next: one', 'last:'), dropped: text('first:', line, 'next: one', 'last:'), kept: edited, edits: [{ 'x.ts': edited }],
    })).toBe(result);
  });

  it.each([
    ['f();', 'held'],
    ['g(1);', 'held'],
    ['return;', 'merged'],
  ])('when the leader drops `%s` and the worker moved it to another place before it changed it, the worker is %s', async (line, result) => {
    const edited = text('first();', ...far, 'enableSlow();', 'last();');
    expect(await run({
      before: text('first();', ...far, 'last();'), dropped: text('first();', line, ...far, 'last();'), kept: edited,
      edits: [{ 'x.ts': text('first();', ...far, line, 'last();') }, { 'x.ts': edited }],
    })).toBe(result);
  });

  it.skipIf(process.platform === 'win32').each([
    ['merges', 'restored', 'lib/v1', 'lib/v2'],
    ['merges', 'restored', 'library/first', 'library/second'],
    ['holds', 'dropped', 'lib/v1', 'lib/v2'],
    ['holds', 'dropped', 'library/first', 'library/second'],
  ])('%s a worker that copied a symlink with its %s target, when that was changed from `%s` to `%s` and back', async (result, _which, before, dropped) => {
    const cwd = fixture.workers[0]!.worktreePath;
    const merges = result === 'merges';
    const point = (repo: string, path: string, target: string): void => {
      const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: target, encoding: 'utf-8', stdio: 'pipe' }).trim();
      git(repo, 'update-index', '--add', '--cacheinfo', `120000,${blob},${path}`);
      git(repo, 'commit', '-m', `Point ${path} to ${target}`);
      git(repo, 'reset', '--hard');
    };
    point(config.repoRoot, 'current', before);
    git(cwd, 'reset', '--hard', config.leaderBranch);
    const base = fixture.getBranchSha(config.leaderBranch);
    const handle = await start(base);
    point(config.repoRoot, 'current', dropped);
    if (merges) point(config.repoRoot, 'current', before);
    git(cwd, 'merge', '--ff-only', config.leaderBranch);
    point(cwd, 'copy', merges ? before : dropped);
    if (!merges) {
      point(config.repoRoot, 'current', before);
      git(cwd, 'merge', '--no-edit', config.leaderBranch);
    }
    git(config.repoRoot, 'reset', '--hard', base);
    await poll(handle);
    expect(leaderFiles().includes('copy')).toBe(merges);
    expect((await handle.drainAndStop()).unmerged).toHaveLength(merges ? 0 : 1);
  });
});
