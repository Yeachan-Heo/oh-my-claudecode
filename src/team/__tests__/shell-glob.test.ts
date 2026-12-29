import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandShellGlob } from '../shell-glob.js';

describe('expandShellGlob', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-shell-glob-'));
    mkdirSync(join(cwd, 'dir'));
    mkdirSync(join(cwd, 'other'));
    for (const name of ['a.txt', 'b.txt', 'B1.md', '.hidden', 'x[1]', 'a-b', 'dir/a.tail', 'dir/.dot', 'other/a.tail']) {
      writeFileSync(join(cwd, name), '');
    }
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  it.each([
    ['*.txt', ['a.txt', 'b.txt']],
    ['?.txt', ['a.txt', 'b.txt']],
    ['[!a].txt', ['b.txt']],
    ['[^a].txt', ['b.txt']],
    ['[b-z].txt', ['b.txt']],
    ['[[:upper:]][[:digit:]].*', ['B1.md']],
    ['a[-.]b', ['a-b']],
    ['a[x\\-y]b', ['a-b']],
    ['?-b', ['a-b']],
    ['a\\-*', ['a-b']],
    ['x\\[*', ['x[1]']],
    ['x[[]1[]]', ['x[1]']],
    ['.h*', ['.hidden']],
    ['dir/*', ['dir/a.tail']],
    ['*/a.tail', ['dir/a.tail', 'other/a.tail']],
    ['./d*/a.tail', ['./dir/a.tail']],
    ['d*/', ['dir/']],
    // The word stays as it is.
    ['a.txt', []],
    ['\\*.txt', []],
    ['*.none', []],
    ['x[1', []],
    ['[z-a].txt', []],
    ['a.txt/*', []],
    ['none/*', []],
  ])('expands %s', (pattern, files) => {
    expect(expandShellGlob(cwd, pattern)).toEqual(files);
  });
});
