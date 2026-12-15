// Tests of the line map of the advisor input (scripts/provider/lib/advisor-input.cjs, shownFromPrompt()): the file names
// read from the prompt are the keys of the map, so a file named like an Object property (constructor, __proto__) gets its
// own list of shown lines, and an ordinary file gives the list it always gave. Works on prompt text only: no worktree,
// git or network is used.
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const requireCjs = createRequire(import.meta.url);
const { shownFromPrompt } = requireCjs(join(REPO, 'scripts', 'provider', 'lib', 'advisor-input.cjs')) as {
  shownFromPrompt: (prompt: string) => Record<string, number[]>;
};

describe('advisor input: shown lines are keyed by file name', () => {
  it('a file named constructor or __proto__ gets its own list of shown lines', () => {
    const prompt = [
      '=== file src/a.js (2 lines) ===',
      '1\tconst a = 1;',
      '2\tconst b = 2;',
      '=== file constructor (1 line) ===',
      '1\tx',
      '=== diff file __proto__ ===',
      '3\t+y',
      '4\t+z',
    ].join('\n');
    const shown = shownFromPrompt(prompt);
    expect(Object.entries(shown)).toEqual([['src/a.js', [1, 2]], ['constructor', [1]], ['__proto__', [3, 4]]]);
  });

  it('a file named toString is kept, and an ordinary file gives the same list as before', () => {
    const shown = shownFromPrompt('=== file toString ===\n5\tq\n=== file notes.md ===\n1\tn\n2\tm\n');
    expect(JSON.stringify(shown)).toBe('{"toString":[5],"notes.md":[1,2]}');
  });
});
