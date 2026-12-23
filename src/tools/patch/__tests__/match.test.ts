import { describe, expect, it } from 'vitest';
import { applyHunks } from '../match.js';
import type { HunkLine, PatchHunk } from '../parser.js';

const ctx = (text: string): HunkLine => ({ kind: 'context', text });
const removed = (text: string): HunkLine => ({ kind: 'remove', text });
const added = (text: string): HunkLine => ({ kind: 'add', text });
const hunk = (over: Partial<PatchHunk>): PatchHunk => ({ lines: [], eof: false, line: 1, ...over });

describe('applyHunks on a CRLF file without a final newline', () => {
  it('reports every match of a one-line context, not only the unterminated last line', () => {
    // Lines of a CRLF file carry a trailing carriage return, except the last line when the file has no final newline.
    const lines = ['x\r', '}\r', 'y\r', '}'];
    expect(() => applyHunks(lines, [hunk({ lines: [ctx('}'), added('z')] })], 'f.txt', true, false)).toThrow(
      'Found 2 matches for hunk 1 in f.txt',
    );
  });
});

describe('applyHunks', () => {
  it('replaces the matched lines', () => {
    const lines = ['a', 'b', 'c'];
    expect(applyHunks(lines, [hunk({ lines: [removed('b'), added('B')] })], 'f.txt')).toEqual(['a', 'B', 'c']);
  });

  it('reports a hunk whose context is not in the file, with the file name and the hunk number', () => {
    const lines = ['a', 'b'];
    const hunks = [hunk({ lines: [removed('a'), added('A')] }), hunk({ lines: [removed('zzz'), added('y')] })];
    expect(() => applyHunks(lines, hunks, 'src/app.py')).toThrow(
      'Failed to find context for hunk 2 in src/app.py',
    );
  });

  it('reports Found N matches when the context occurs more than once and no header picks one', () => {
    const lines = ['x', 'same', 'y', 'same', 'z'];
    expect(() => applyHunks(lines, [hunk({ lines: [removed('same'), added('changed')] })], 'f.txt')).toThrow(
      'Found 2 matches for hunk 1 in f.txt',
    );
  });

  it('changes the context that follows the header when the header names a line before it', () => {
    const lines = ['def hi():', '  return 1', '', 'def greet():', '  return 1'];
    const out = applyHunks(
      lines,
      [hunk({ header: 'def greet():', lines: [removed('  return 1'), added('  return 2')] })],
      'f.txt',
    );
    expect(out).toEqual(['def hi():', '  return 1', '', 'def greet():', '  return 2']);
  });

  it('refuses a header that no line matches', () => {
    expect(() =>
      applyHunks(['a'], [hunk({ header: 'def missing():', lines: [removed('a'), added('b')] })], 'f.txt'),
    ).toThrow('Failed to find context for hunk 1 in f.txt');
  });

  it('matches a context line that has trailing spaces in the file to the line without them', () => {
    const lines = ['value = 1   ', 'other'];
    expect(applyHunks(lines, [hunk({ lines: [removed('value = 1'), added('value = 2')] })], 'f.txt')).toEqual([
      'value = 2',
      'other',
    ]);
  });

  it('keeps the file text of an unchanged context line that differs from the patch in trailing spaces', () => {
    const lines = ['value = 1   ', 'other'];
    expect(applyHunks(lines, [hunk({ lines: [ctx('value = 1'), removed('other'), added('OTHER')] })], 'f.txt')).toEqual([
      'value = 1   ',
      'OTHER',
    ]);
  });

  it('matches typographic quotes in the patch to ASCII quotes in the file', () => {
    const lines = ['print("hi")'];
    const patchOld = 'print(\u201Chi\u201D)';
    expect(applyHunks(lines, [hunk({ lines: [removed(patchOld), added('print("bye")')] })], 'f.txt')).toEqual([
      'print("bye")',
    ]);
  });

  it('keeps a curly quote in an unchanged context line and rewrites only the changed line', () => {
    const lines = ['print(\u201Chi\u201D)', 'b'];
    const out = applyHunks(lines, [hunk({ lines: [ctx('print("hi")'), removed('b'), added('B')] })], 'f.txt');
    expect(out).toEqual(['print(\u201Chi\u201D)', 'B']);
  });

  it('writes the file line ending on added lines of a CRLF file and keeps the file lines', () => {
    const lines = ['a\r', 'b\r', 'c\r'];
    expect(applyHunks(lines, [hunk({ lines: [ctx('a'), removed('b'), added('B')] })], 'f.txt', true)).toEqual([
      'a\r',
      'B\r',
      'c\r',
    ]);
  });

  it('adds no carriage return to the last line of a CRLF file that has no final newline', () => {
    expect(applyHunks(['a\r', 'b'], [hunk({ lines: [removed('b'), added('B')] })], 'f.txt', true, false)).toEqual([
      'a\r',
      'B',
    ]);
  });

  it('gives the old last line of a CRLF file with no final newline a carriage return when a line follows it', () => {
    expect(applyHunks(['a\r', 'b'], [hunk({ lines: [ctx('b'), added('c')] })], 'f.txt', true, false)).toEqual([
      'a\r',
      'b\r',
      'c',
    ]);
  });

  it('matches an exact CRLF header before a punctuation-equivalent earlier header', () => {
    const lines = ['say \u201Cx\u201D\r', 'body\r', 'say "x"\r', 'body\r'];
    const out = applyHunks(
      lines,
      [hunk({ header: 'say "x"', lines: [removed('body'), added('BODY')] })],
      'f.txt',
      true,
    );
    expect(out).toEqual(['say \u201Cx\u201D\r', 'body\r', 'say "x"\r', 'BODY\r']);
  });

  it('refuses hunk matching that would take too much quadratic work', () => {
    const lines = Array.from({ length: 5000 }, () => 'a');
    const old = [...Array.from({ length: 2499 }, () => 'a'), 'b'];
    const huge = hunk({ lines: [...old.map(removed), added('z')] });
    expect(() => applyHunks(lines, [huge], 'big.txt')).toThrow(/work limit exceeded/);
  });

  it('refuses context whose indentation differs from the file', () => {
    expect(() => applyHunks(['    return x'], [hunk({ lines: [removed('  return x'), added('  return y')] })], 'f.py')).toThrow(
      'Failed to find context for hunk 1 in f.py',
    );
  });

  it('finds a header line whatever its indentation', () => {
    const lines = ['class A:', '    def greet():', '        return 1'];
    expect(
      applyHunks(lines, [hunk({ header: 'def greet():', lines: [removed('        return 1'), added('        return 2')] })], 'f.py'),
    ).toEqual(['class A:', '    def greet():', '        return 2']);
  });

  it('matches CR-terminated lines independently of the dominant LF newline', () => {
    const lines = ['anchor', 'value\r', 'middle', 'value'];
    expect(
      applyHunks(lines, [hunk({ header: 'anchor', lines: [removed('value'), added('updated')] })], 'f.txt', false),
    ).toEqual(['anchor', 'updated', 'middle', 'value']);
  });

  it('reports every CRLF and LF match in a mixed-EOL file without a header', () => {
    expect(() =>
      applyHunks(['value\r', 'value'], [hunk({ lines: [removed('value'), added('updated')] })], 'f.txt', false),
    ).toThrow('Found 2 matches for hunk 1 in f.txt');
  });

  it('inserts after the header line when the hunk has no lines to replace', () => {
    expect(applyHunks(['def a():', 'end'], [hunk({ header: 'def a():', lines: [added('  pass')] })], 'f.txt')).toEqual([
      'def a():',
      '  pass',
      'end',
    ]);
  });

  it('rejects an insertion-only EOF hunk whose header does not match the last line', () => {
    const lines = ['function a() {', '}', 'function b() {', '}'];
    expect(() =>
      applyHunks(lines, [hunk({ header: '}', lines: [added('// end')], eof: true })], 'f.txt'),
    ).toThrow(/Failed to find context for hunk 1 in f\.txt/);
  });

  it('inserts an insertion-only EOF hunk after a header on the last line', () => {
    expect(
      applyHunks(['a', '}'], [hunk({ header: '}', lines: [added('// end')], eof: true })], 'f.txt'),
    ).toEqual(['a', '}', '// end']);
  });

  it('appends a hunk without context at the end of the file', () => {
    expect(applyHunks(['a'], [hunk({ lines: [added('b')] })], 'f.txt')).toEqual(['a', 'b']);
  });

  it('matches the end of the file for a hunk that ends with End of File', () => {
    const lines = ['x', 'end', 'x', 'end'];
    expect(applyHunks(lines, [hunk({ lines: [removed('end'), added('END')], eof: true })], 'f.txt')).toEqual([
      'x',
      'end',
      'x',
      'END',
    ]);
  });

  it('applies hunks in order, each searched after the place where the previous one ended', () => {
    // Without a header, the second hunk's context 'b' occurs at index 1 and 3. Only the cursor after hunk 1 leaves index 3.
    const lines = ['x', 'b', 'y', 'b'];
    const out = applyHunks(
      lines,
      [
        hunk({ lines: [removed('y'), added('Y')] }),
        hunk({ lines: [removed('b'), added('B')] }),
      ],
      'f.txt',
    );
    expect(out).toEqual(['x', 'b', 'Y', 'B']);
  });

  it('refuses a hunk whose context lies before the place where the previous hunk ended', () => {
    expect(() =>
      applyHunks(
        ['x', 'b', 'y'],
        [
          hunk({ lines: [removed('y'), added('Y')] }),
          hunk({ lines: [removed('b'), added('B')] }),
        ],
        'f.txt',
      ),
    ).toThrow('Failed to find context for hunk 2 in f.txt');
  });
});
