// A commit moves thousands of lines to another file and renames what each one defines. The lines share only common words, so
// comparing each old line with every new one would stall the team for many seconds.
import { describe, expect, it } from 'vitest';
import { editedMovesOf, followLines, hasCall, isEntry } from '../line-history.js';
import { commit, config, useDroppedCommitFixture } from './helpers/dropped-commit-fixture.js';

describe('edited moves of many lines', () => {
  const lines = (line: (i: number) => string): string[] => Array.from({ length: 8_000 }, (_, i) => line(i));

  it.each([
    ['one common word', (name: string) => `const ${name} = sharedThing();`, [], 0],
    ['two common words', (name: string) => `const ${name} = sharedThing(otherThing);`, [], 8_000],
    ['one common word, with every old name in one new line', (name: string) => `const ${name} = sharedThing();`, lines((i) => `log(before${i});`), 0],
  ] as Array<[string, (name: string) => string, string[], number]>)('is fast for lines with %s', (_name, line, others, found) => {
    const started = performance.now();
    const moves = editedMovesOf(lines((i) => line(`before${i}`)), [...lines((i) => line(`after${i}`)), ...others]);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(moves.size).toBe(found);
  }, 60_000);

  it('still finds a line with more than half of the words of an old one', () => {
    const moves = editedMovesOf(
      ['const limit = readSetting(config);', 'sendReport(user, today);'],
      ['const maximum = readSetting(config);', 'sendReport(user, tomorrow);', 'sendReport(team, tomorrow);'],
    );
    expect(Array.from(moves)).toEqual([
      ['const maximum = readSetting(config);', 'const limit = readSetting(config);'],
      ['sendReport(user, tomorrow);', 'sendReport(user, today);'],
    ]);
  });
});

describe('a long line', () => {
  useDroppedCommitFixture();

  const shapes: Array<[string, string]> = [
    ['one word', 'a'], ['words', 'word '], ['encoded data', 'aGVsbG8+/'], ['spaces', ' '], ['commas', 'a,'], ['brackets', '['], ['words and brackets', 'a['],
    ['angle brackets', 'a<'], ['round brackets', '('], ['words and round brackets', 'a ('], ['backticks', 'a`'], ['quotes', '"\\'], ['slashes', '=/['],
    ['comment signs', '/*'], ['closed comments', '/**/'], ['closed comments and spaces', ' /* */ '], ['ends of comments', '*/'], ['questions', 'a?'], ['names with dots', 'a.'], ['equal signs', 'a='], ['numbers', '1'],
    ['declarations', 'function a(){}'], ['declarations of values', 'const a=function(){};'], ['methods', 'a(){}'], ['open bodies', 'function a(){'],
  ];

  it.each(shapes)('is read fast: %s', (_name, part) => {
    const long = `x ${part.repeat(Math.ceil(20_000 / part.length))} x`;
    const short = `x ${part.repeat(Math.ceil(450 / part.length))} x`;
    const started = performance.now();
    for (const line of [long, `"${long}`, `const data = ${long}`, ...Array.from({ length: 500 }, () => short)]) {
      hasCall(line);
      isEntry(line);
    }
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 120_000);

  it.each(shapes)('is followed fast in place of a call: %s', (_name, part) => {
    const dropped = commit(config.repoRoot, 'long.ts', 'enableFast();\nother\n');
    const tip = commit(config.repoRoot, 'long.ts', `x ${part.repeat(Math.ceil(20_000 / part.length))} x\nother\n`);
    const started = performance.now();
    followLines(config.repoRoot, dropped, new Map([['long.ts', new Map([[1, 'enableFast();']])]]), tip);
    expect(performance.now() - started).toBeLessThan(4_000);
  }, 120_000);

  it.each([
    ['await enableSlow(', true], ['await enableSlow (', true], ['html`', true], ['handlers["slow"](', true], ['handlers["slow"] (', true], ['x = new Slow;', true], ['await  enableSlow   (1', true], ['a new mode', false], ['"no call"', false],
  ])('still shows whether it calls something: %s', (start, expected) => {
    expect(hasCall(`${start}${'"data", '.repeat(1_000)}`)).toBe(expected);
  });
});
