import { describe, expect, it } from 'vitest';
import { applyHunks } from '../match.js';
import type { PatchHunk } from '../parser.js';

const hunk = (over: Partial<PatchHunk>): PatchHunk => ({ old: [], next: [], eof: false, line: 1, ...over });

describe('applyHunks', () => {
  it('replaces the matched lines', () => {
    const lines = ['a', 'b', 'c'];
    expect(applyHunks(lines, [hunk({ old: ['b'], next: ['B'] })], 'f.txt')).toEqual(['a', 'B', 'c']);
  });

  it('reports a hunk whose context is not in the file, with the file name and the hunk number', () => {
    const lines = ['a', 'b'];
    const hunks = [hunk({ old: ['a'], next: ['A'] }), hunk({ old: ['zzz'], next: ['y'] })];
    expect(() => applyHunks(lines, hunks, 'src/app.py')).toThrow(
      'Failed to find context for hunk 2 in src/app.py',
    );
  });

  it('reports Found N matches when the context occurs more than once and no header picks one', () => {
    const lines = ['x', 'same', 'y', 'same', 'z'];
    expect(() => applyHunks(lines, [hunk({ old: ['same'], next: ['changed'] })], 'f.txt')).toThrow(
      'Found 2 matches for hunk 1 in f.txt',
    );
  });

  it('changes the context that follows the header when the header names a line before it', () => {
    const lines = ['def hi():', '  return 1', '', 'def greet():', '  return 1'];
    const out = applyHunks(
      lines,
      [hunk({ header: 'def greet():', old: ['  return 1'], next: ['  return 2'] })],
      'f.txt',
    );
    expect(out).toEqual(['def hi():', '  return 1', '', 'def greet():', '  return 2']);
  });

  it('refuses a header that no line matches', () => {
    expect(() =>
      applyHunks(['a'], [hunk({ header: 'def missing():', old: ['a'], next: ['b'] })], 'f.txt'),
    ).toThrow('Failed to find context for hunk 1 in f.txt');
  });

  it('matches a context line that has trailing spaces in the file to the line without them', () => {
    const lines = ['value = 1   ', 'other'];
    expect(applyHunks(lines, [hunk({ old: ['value = 1'], next: ['value = 2'] })], 'f.txt')).toEqual([
      'value = 2',
      'other',
    ]);
  });

  it('matches typographic quotes in the patch to ASCII quotes in the file', () => {
    const lines = ['print("hi")'];
    const patchOld = ['print(\u201Chi\u201D)'];
    expect(applyHunks(lines, [hunk({ old: patchOld, next: ['print("bye")'] })], 'f.txt')).toEqual(['print("bye")']);
  });

  it('inserts after the header line when the hunk has no lines to replace', () => {
    expect(applyHunks(['def a():', 'end'], [hunk({ header: 'def a():', next: ['  pass'] })], 'f.txt')).toEqual([
      'def a():',
      '  pass',
      'end',
    ]);
  });

  it('appends a hunk without context at the end of the file', () => {
    expect(applyHunks(['a'], [hunk({ next: ['b'] })], 'f.txt')).toEqual(['a', 'b']);
  });

  it('matches the end of the file for a hunk that ends with End of File', () => {
    const lines = ['x', 'end', 'x', 'end'];
    expect(applyHunks(lines, [hunk({ old: ['end'], next: ['END'], eof: true })], 'f.txt')).toEqual([
      'x',
      'end',
      'x',
      'END',
    ]);
  });

  it('applies hunks in order, each searched after the place where the previous one ended', () => {
    const lines = ['a', 'b', 'c', 'b'];
    const out = applyHunks(
      lines,
      [hunk({ old: ['a'], next: ['1'] }), hunk({ header: 'c', old: ['b'], next: ['2'] })],
      'f.txt',
    );
    expect(out).toEqual(['1', 'b', 'c', '2']);
  });
});
