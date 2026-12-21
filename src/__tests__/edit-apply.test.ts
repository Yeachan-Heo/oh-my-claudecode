import { describe, expect, it } from 'vitest';
import {
  applyOps,
  compileFind,
  joinLines,
  moveDestination,
  parseFind,
  parseHashline,
  parseInput,
  snapshotTag,
  splitLines,
} from '../../scripts/lib/edit-apply.mjs';

const errorCode = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

function hashlineOps(file: string, body: string[]): string {
  const source = splitLines(file);
  return joinLines(applyOps(source.lines, parseHashline(body).ops), source);
}

function findEdit(file: string, input: string): string {
  const source = splitLines(file);
  const [section] = parseInput(input);
  return joinLines(applyOps(source.lines, compileFind(source.lines, parseFind(section.body))), source);
}

describe('snapshotTag', () => {
  it('is four uppercase hex characters and ignores CRLF line endings', () => {
    expect(snapshotTag('a\nb\n')).toMatch(/^[0-9A-F]{4}$/);
    expect(snapshotTag('a\r\nb\r\n')).toBe(snapshotTag('a\nb\n'));
    expect(snapshotTag('a\nb\n')).not.toBe(snapshotTag('a\nc\n'));
  });
});

describe('line layouts', () => {
  it('splits empty text and joins both empty layouts', () => {
    expect(splitLines('')).toEqual({ lines: [], trailingNewline: false, eol: '\n' });
    expect(joinLines([], { trailingNewline: false, eol: '\n' })).toBe('');
    expect(joinLines([], { trailingNewline: true, eol: '\n' })).toBe('');
  });

  it('inserts into an empty file and deletes a whole file', () => {
    expect(hashlineOps('', ['PUT <1:', '+x'])).toBe('x');
    expect(hashlineOps('a\nb\n', ['CUT 1.=2'])).toBe('');
  });
});

describe('hashline operations', () => {
  it('replaces one line from a PUT with a + body', () => {
    expect(hashlineOps('1\n2\n3\n', ['PUT 2.=2:', '+dwa'])).toBe('1\ndwa\n3\n');
  });

  it('inserts at the head and at the tail', () => {
    expect(hashlineOps('a\n', ['PUT <1:', '+h', 'PUT >$:', '+t'])).toBe('h\na\nt\n');
  });

  it('deletes a range with CUT', () => {
    expect(hashlineOps('1\n2\n3\n', ['CUT 2.=2'])).toBe('1\n3\n');
  });

  it('turns a lone + into a blank line and keeps a + that starts the text', () => {
    expect(hashlineOps('a\n', ['PUT 1.=1:', '+', '++ item'])).toBe('\n+ item\n');
  });

  it('refuses two ranges that share a line with overlap', () => {
    expect(errorCode(() => hashlineOps('1\n2\n3\n', ['PUT 1.=2:', '+x', 'PUT 2.=3:', '+y']))).toBe('overlap');
  });

  it('refuses a line past the end with out_of_range', () => {
    expect(errorCode(() => hashlineOps('1\n2\n3\n', ['PUT 9.=9:', '+x']))).toBe('out_of_range');
  });

  it('refuses a negative, fractional or past-end insertion gap with out_of_range', () => {
    for (const gap of [-1, 0.5, 2]) {
      expect(errorCode(() => applyOps(['a'], [{ type: 'insert', gap, body: ['x'] }])), String(gap)).toBe(
        'out_of_range',
      );
    }
  });

  it('refuses an edit that changes nothing with no_change', () => {
    expect(errorCode(() => hashlineOps('1\n2\n3\n', ['PUT 2.=2:', '+2']))).toBe('no_change');
  });

  it('keeps the CRLF line endings of the file, and the missing final newline', () => {
    expect(hashlineOps('1\r\n2\r\n3\r\n', ['PUT 2.=2:', '+dwa'])).toBe('1\r\ndwa\r\n3\r\n');
    expect(hashlineOps('1\r\n2', ['PUT 2.=2:', '+x'])).toBe('1\r\nx');
  });

  it('puts a PUT <N or PUT >N row at the gap before or after line N', () => {
    expect(hashlineOps('a\nb\n', ['PUT <2:', '+x'])).toBe('a\nx\nb\n');
    expect(hashlineOps('a\nb\n', ['PUT >1:', '+x'])).toBe('a\nx\nb\n');
    expect(parseHashline(['PUT >$:', '+x']).ops).toEqual([{ type: 'insert', gap: 'end', body: ['x'] }]);
  });

  it('refuses PUT >0 because PUT >N means after line N and line numbers start at 1', () => {
    expect(errorCode(() => parseHashline(['PUT >0:', '+x']))).toBe('parse');
    expect(parseHashline(['PUT >1:', '+x']).ops).toEqual([{ type: 'insert', gap: 1, body: ['x'] }]);
  });

  it('refuses zero and reversed hashline coordinates with parse', () => {
    for (const row of ['PUT 0.=1:', 'PUT 2.=1:', 'PUT 1.=0:', 'PUT <0:', 'CUT 0.=1', 'PUT 0*:', 'CUT 0*']) {
      expect(errorCode(() => parseHashline([row])), row).toBe('parse');
    }
  });

  it('refuses an insert that falls inside a changed range with overlap, and allows one at its edge', () => {
    const lines = ['1', '2', '3'];
    expect(errorCode(() => applyOps(lines, [
      { type: 'range', a: 0, b: 2, body: ['x'] },
      { type: 'insert', gap: 1, body: ['y'] },
    ]))).toBe('overlap');
    expect(applyOps(lines, [
      { type: 'range', a: 1, b: 2, body: ['x'] },
      { type: 'insert', gap: 1, body: ['y'] },
    ])).toEqual(['1', 'y', 'x', '3']);
  });

  it('appends large replacement and insert bodies without spreading them into a call', () => {
    const body = Array.from({ length: 200_000 }, (_, index) => `r${index}`);
    const out = applyOps(['a'], [
      { type: 'range', a: 0, b: 1, body },
      { type: 'insert', gap: 1, body },
    ]);
    expect(out).toHaveLength(400_000);
    expect(out[0]).toBe('r0');
    expect(out[199_999]).toBe('r199999');
    expect(out[200_000]).toBe('r0');
  });

  it('aggregates many inserts at the same gap without copying the accumulated body', () => {
    const count = 40_000;
    const ops = Array.from({ length: count }, () => ({ type: 'insert' as const, gap: 0, body: ['x'] }));
    expect(applyOps(['a'], ops)).toHaveLength(count + 1);
  });

  it('validates many insert boundaries without an all-pairs scan', () => {
    const count = 50_000;
    const lines = Array.from({ length: count }, (_, index) => `l${index}`);
    const ops = Array.from({ length: count }, (_, index) => [
      { type: 'range' as const, a: index, b: index + 1, body: ['x'] },
      { type: 'insert' as const, gap: index + 1, body: ['y'] },
    ]).flat();
    expect(applyOps(lines, ops)).toHaveLength(2 * count);
  });

  it('reads a + body that contains a Unicode line separator', () => {
    const lineSeparator = String.fromCharCode(0x2028);
    const paragraphSeparator = String.fromCharCode(0x2029);
    expect(hashlineOps('a\n', ['PUT 1.=1:', `+${lineSeparator}x`])).toBe(`${lineSeparator}x\n`);
    expect(hashlineOps('a\n', ['PUT 1.=1:', `+x${paragraphSeparator}y`])).toBe(`x${paragraphSeparator}y\n`);
  });

  it('parses a block operation but refuses it in applyOps until the caller resolves it', () => {
    expect(parseHashline(['CUT 2*']).ops).toEqual([{ type: 'block', line: 2, cut: true, body: [] }]);
    expect(parseHashline(['PUT 2*:', '+x']).ops).toEqual([{ type: 'block', line: 2, cut: false, body: ['x'] }]);
    expect(errorCode(() => hashlineOps('1\n2\n', ['CUT 2*']))).toBe('parse');
  });

  it('reads the destination of MV with or without the double quotes, and refuses a second MV', () => {
    expect(parseHashline(['MV new.txt']).mv).toBe('new.txt');
    expect(parseHashline(['MV "a b.txt"']).mv).toBe('a b.txt');
    expect(errorCode(() => parseHashline(['MV a.txt', 'MV b.txt']))).toBe('parse');
  });

  it('trims and unquotes the destination of MV through moveDestination', () => {
    expect(moveDestination('  "a b.txt"  ')).toBe('a b.txt');
    expect(moveDestination('plain.txt')).toBe('plain.txt');
  });

  it('refuses an empty PUT, an unknown line and a body row outside a PUT with parse', () => {
    expect(errorCode(() => hashlineOps('1\n', ['PUT 1.=1:']))).toBe('parse');
    expect(errorCode(() => hashlineOps('1\n', ['FOO']))).toBe('parse');
    expect(errorCode(() => hashlineOps('1\n', ['+x']))).toBe('parse');
  });

  it('parses REM and MV as file operations', () => {
    expect(parseHashline(['REM']).rem).toBe(true);
    expect(parseHashline(['MV "new name.txt"']).mv).toBe('new name.txt');
    expect(errorCode(() => parseHashline(['REM', 'PUT 1.=1:', '+x']))).toBe('parse');
  });
});

describe('find operations', () => {
  it('replaces unique find blocks in order, against the original file', () => {
    const file = '1\n2\n3\n';
    const input = '@@:open a.txt\n@@:find\n2\n@@:rep\ndwa\n@@:find\n3\n@@:rep\ntrzy';
    expect(findEdit(file, input)).toBe('1\ndwa\ntrzy\n');
  });

  it('refuses a find with two matches for @@:rep with ambiguous_boundary', () => {
    expect(errorCode(() => findEdit('x\nx\n', '@@:open a\n@@:find\nx\n@@:rep\ny'))).toBe('ambiguous_boundary');
  });

  it('refuses a find without a match with no_match', () => {
    expect(errorCode(() => findEdit('x\n', '@@:open a\n@@:find\nz\n@@:rep\ny'))).toBe('no_match');
  });

  it('replaces every whole-word match of a bare identifier with @@:repn', () => {
    expect(findEdit('foo\nfoobar\n', '@@:open a\n@@:find\nfoo\n@@:repn\nbar')).toBe('bar\nfoobar\n');
  });

  it('lets a no-op identifier replacement reach applyOps instead of reporting no_match', () => {
    expect(errorCode(() => findEdit('foo\n', '@@:open a\n@@:find\nfoo\n@@:repn\nfoo'))).toBe('no_change');
    expect(
      findEdit('foo\nbar\n', '@@:open a\n@@:find\nfoo\n@@:repn\nfoo\n@@:find\nbar\n@@:rep\nbaz'),
    ).toBe('foo\nbaz\n');
  });

  it('keeps Unicode identifier neighbors out of a bare-identifier replacement', () => {
    const file = `foo\u00e9\n\u03b1foo\nfoo\n`;
    expect(findEdit(file, '@@:open a\n@@:find\nfoo\n@@:repn\nbar')).toBe(`foo\u00e9\n\u03b1foo\nbar\n`);
  });

  it('treats a Unicode identifier and a $ or _ identifier as a bare identifier', () => {
    expect(findEdit('x = caf\u00e9 + 1\ncaf\u00e9x\n', '@@:open a\n@@:find\ncaf\u00e9\n@@:repn\nbar')).toBe(
      'x = bar + 1\ncaf\u00e9x\n',
    );
    expect(findEdit('foo$bar\nfoo_bar\nfoo\n', '@@:open a\n@@:find\nfoo\n@@:repn\nbaz')).toBe(
      'foo$bar\nfoo_bar\nbaz\n',
    );
  });

  it('refuses a bare-identifier repn with no replacement line or more than one', () => {
    expect(errorCode(() => findEdit('foo\n', '@@:open a\n@@:find\nfoo\n@@:repn'))).toBe('parse');
    expect(errorCode(() => findEdit('foo\n', '@@:open a\n@@:find\nfoo\n@@:repn\nx\ny'))).toBe('parse');
  });

  it('refuses a bare-identifier repn with no whole-word match with no_match', () => {
    expect(errorCode(() => findEdit('x\n', '@@:open a\n@@:find\nfoo\n@@:repn\nbar'))).toBe('no_match');
  });

  it('replaces every match of a multi-line block with @@:repn', () => {
    expect(findEdit('a\nb\na\nb\n', '@@:open a\n@@:find\na\nb\n@@:repn\nz')).toBe('z\nz\n');
  });

  it('advances the tail cursor across repeated ellipsis matches with @@:repn', () => {
    expect(
      findEdit('a\nX1\nb\na\nX2\nb\n', '@@:open a\n@@:find\na\n…\nb\n@@:repn\na\n…\nc'),
    ).toBe('a\nX1\nc\na\nX2\nc\n');
  });

  it('deletes the block when the replacement has no body rows', () => {
    expect(findEdit('1\n2\n3\n', '@@:open a\n@@:find\n2\n@@:rep')).toBe('1\n3\n');
  });

  it('inserts raw lines after the block with @@:after', () => {
    expect(findEdit('1\n2\n3\n', '@@:open a\n@@:find\n2\n@@:after\nX')).toBe('1\n2\nX\n3\n');
  });

  it('reuses the text captured by a … row on the old side on the new side', () => {
    expect(findEdit('a\nX\nY\nb\n', '@@:open a\n@@:find\na\n…\nb\n@@:rep\na\n…\nc')).toBe('a\nX\nY\nc\n');
  });

  it('indexes the … tail once instead of rescanning the suffix for every head match', () => {
    const rows = Array.from({ length: 4000 }, () => 'a');
    let indexReads = 0;
    const counted = new Proxy(rows, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/.test(key)) indexReads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const input = ['@@:open a', '@@:find', 'a', '…', 'b', '@@:rep', 'x'];
    expect(errorCode(() => compileFind(counted, parseFind(input)))).toBe('no_match');
    // A suffix scan per head reads about n²/2 lines; one tail index reads each line a constant number of times.
    expect(indexReads).toBeLessThan(10 * rows.length);
  });

  it('keeps ellipsis captures as bounds so an ambiguous edit does not slice one per head', () => {
    const rows = [...Array.from({ length: 4000 }, () => 'a'), 'b'];
    let slices = 0;
    const counted = new Proxy(rows, {
      get(target, key, receiver) {
        if (key === 'slice') {
          return (start?: number, end?: number) => {
            slices++;
            return target.slice(start, end);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const input = ['@@:open a', '@@:find', 'a', '…', 'b', '@@:rep', 'x'];
    expect(errorCode(() => compileFind(counted, parseFind(input)))).toBe('ambiguous_boundary');
    expect(slices).toBe(0);
  });

  it('matches a literal header row that is escaped with a backslash', () => {
    expect(findEdit('@@:open x\n', '@@:open a\n@@:find\n\\@@:open x\n@@:rep\nQ')).toBe('Q\n');
  });

  it('refuses a find without an action and a find with no lines with parse', () => {
    expect(errorCode(() => parseFind(['@@:open a', '@@:find', 'x']))).toBe('parse');
    expect(errorCode(() => parseFind(['@@:open a', '@@:find', '@@:rep', 'y']))).toBe('parse');
  });

  it('refuses malformed find sections with parse', () => {
    const cases = [
      [],
      ['@@:open', '@@:find', 'x', '@@:rep', 'y'],
      ['@@:open ', '@@:find', 'x', '@@:rep', 'y'],
      ['@@:open a', 'text'],
      ['@@:open a'],
      ['@@:open a', '@@:rep', 'y'],
      ['@@:open a', '@@:find', 'x', '@@:rep', 'y', '@@:rep', 'z'],
      ['@@:open a', '@@:find', 'x', '@@:wat', 'y'],
      ['@@:open a', '@@:find', 'x', '@@:rep', 'y', '@@:open b'],
    ];
    for (const body of cases) {
      expect(errorCode(() => parseFind(body)), body.join('|')).toBe('parse');
    }
  });

  it('inserts before the match with @@:before and reads the … guards of the old and new side', () => {
    expect(findEdit('1\n2\n3\n', '@@:open a\n@@:find\n2\n@@:before\nX')).toBe('1\nX\n2\n3\n');
    expect(errorCode(() => findEdit('a\nb\n', '@@:open a\n@@:find\na\n@@:rep\nx\n…'))).toBe('parse');
    expect(errorCode(() => findEdit('a\nb\n', '@@:open a\n@@:find\na\n…\nb\n…\nc\n@@:rep\nx'))).toBe('parse');
    expect(errorCode(() => findEdit('a\nb\n', '@@:open a\n@@:find\n…\nb\n@@:rep\nx'))).toBe('parse');
    expect(
      errorCode(() => findEdit('a\nX\nb\n', '@@:open a\n@@:find\na\n…\nb\n@@:rep\nx\n…\n…')),
    ).toBe('parse');
    expect(errorCode(() => findEdit('a\nb\n', '@@:open a\n@@:find\na\n…\n@@:rep\nx'))).toBe('parse');
  });

  it('reuses an ellipsis capture in the body of @@:after', () => {
    expect(findEdit('X\na\nY\nb\n', '@@:open a\n@@:find\na\n…\nb\n@@:after\na\n…\nc')).toBe(
      'X\na\nY\nb\na\nY\nc\n',
    );
  });

  it('keeps a [ row without a # as find text', () => {
    expect(findEdit('a\n[b]\nc\n', '@@:open a\n@@:find\n[b]\n@@:rep\nz')).toBe('a\nz\nc\n');
  });

  it('ends a find section at a hashline header, and keeps an escaped header row as text', () => {
    const sections = parseInput('@@:open a.txt\n@@:find\nx\n@@:rep\ny\n[b.txt#CD34]\nREM');
    expect(sections.map((s) => s.format)).toEqual(['find', 'hashline']);
    expect(sections[1]).toMatchObject({ path: 'b.txt', tag: 'CD34' });
    const [escaped] = parseInput('@@:open a.txt\n@@:find\n\\[b.txt#CD34]\n@@:rep\ny');
    expect(parseFind(escaped.body).edits[0].find).toEqual(['[b.txt#CD34]']);
  });

  it('splits one input into one section per @@:open', () => {
    const sections = parseInput('@@:open a\n@@:find\nx\n@@:rep\ny\n@@:open b\n@@:find\nz\n@@:rep\nw');
    expect(sections.map((s) => s.format)).toEqual(['find', 'find']);
  });
});

describe('input sections', () => {
  it('reads the path and the 4-character tag of each hashline header', () => {
    const sections = parseInput('[a.txt#AB12]\nPUT 1.=1:\n+q\n[b.txt#CD34]\nREM');
    expect(sections).toHaveLength(2);
    expect(sections[0]).toMatchObject({ format: 'hashline', path: 'a.txt', tag: 'AB12' });
    expect(sections[1]).toMatchObject({ format: 'hashline', path: 'b.txt', tag: 'CD34' });
  });

  it('refuses a header without a tag with missing_tag', () => {
    expect(errorCode(() => parseInput('[a.txt]\nREM'))).toBe('missing_tag');
  });

  it('refuses a header whose tag is not four upper-case hex characters with parse', () => {
    expect(errorCode(() => parseInput('[a.txt#zz12]\nREM'))).toBe('parse');
  });

  it('refuses text before the first header with parse', () => {
    expect(errorCode(() => parseInput('PUT 1.=1:\n+x'))).toBe('parse');
  });

  it('refuses a malformed, pathless or empty header with parse', () => {
    for (const input of ['[a#AB12', '[#AB12]', '']) {
      expect(errorCode(() => parseInput(input)), input).toBe('parse');
    }
  });
});
