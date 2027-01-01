// A commit moves thousands of lines to another file and renames what each one defines. The lines share only common words, so
// comparing each old line with every new one would stall the team for many seconds.
import { describe, expect, it } from 'vitest';
import { editedMovesOf } from '../line-history.js';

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
