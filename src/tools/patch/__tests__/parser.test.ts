import { describe, expect, it } from 'vitest';
import { parsePatch } from '../parser.js';

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

describe('parsePatch', () => {
  it('parses add, update with move and hunk, and delete, in order', () => {
    const input = [
      BEGIN,
      '*** Add File: a.txt',
      '+hello',
      '*** Update File: src/app.py',
      '*** Move to: src/main.py',
      '@@ def greet():',
      '-print("Hi")',
      '+print("Hello")',
      '*** Delete File: old.txt',
      END,
      '',
    ].join('\n');
    expect(parsePatch(input)).toEqual([
      { kind: 'add', path: 'a.txt', lines: ['hello'] },
      {
        kind: 'update',
        path: 'src/app.py',
        moveTo: 'src/main.py',
        hunks: [
          {
            header: 'def greet():',
            lines: [
              { kind: 'remove', text: 'print("Hi")' },
              { kind: 'add', text: 'print("Hello")' },
            ],
            eof: false,
            line: 6,
          },
        ],
      },
      { kind: 'delete', path: 'old.txt' },
    ]);
  });

  it('reads context lines with their leading space and a blank line as empty context', () => {
    const input = [BEGIN, '*** Update File: f.txt', '@@', ' a', '', '-b', '+c', END].join('\n');
    const [op] = parsePatch(input);
    expect(op).toMatchObject({
      kind: 'update',
      hunks: [
        {
          lines: [
            { kind: 'context', text: 'a' },
            { kind: 'context', text: '' },
            { kind: 'remove', text: 'b' },
            { kind: 'add', text: 'c' },
          ],
        },
      ],
    });
  });

  it('leaves the header of a hunk without text out of the hunk', () => {
    const input = [BEGIN, '*** Update File: f.txt', '@@', '-x', '+y', END].join('\n');
    const [op] = parsePatch(input);
    expect(op.kind === 'update' && op.hunks[0].header).toBeUndefined();
  });

  it('marks a hunk that ends with End of File', () => {
    const input = [BEGIN, '*** Update File: f.txt', '@@', '-x', '+y', '*** End of File', END].join('\n');
    const [op] = parsePatch(input);
    expect(op).toMatchObject({ kind: 'update', hunks: [{ eof: true }] });
  });

  it('gives an add with no content lines an empty list', () => {
    expect(parsePatch([BEGIN, '*** Add File: empty.txt', END].join('\n'))).toEqual([
      { kind: 'add', path: 'empty.txt', lines: [] },
    ]);
  });

  it('reports the line number of a line it does not understand', () => {
    const input = [BEGIN, '*** Delete File: a.txt', 'oops', END].join('\n');
    expect(() => parsePatch(input)).toThrow(/line 3/);
  });

  it('reports line 1 when the patch does not start with Begin Patch', () => {
    expect(() => parsePatch('*** Delete File: a.txt\n' + END)).toThrow(/line 1/);
  });

  it('refuses a patch without End Patch', () => {
    expect(() => parsePatch([BEGIN, '*** Delete File: a.txt'].join('\n'))).toThrow(/End Patch/);
  });

  it('refuses an update with no hunk and no move', () => {
    expect(() => parsePatch([BEGIN, '*** Update File: f.txt', END].join('\n'))).toThrow(/no hunks/);
  });

  it('refuses a file header without a path', () => {
    expect(() => parsePatch([BEGIN, '*** Delete File: ', END].join('\n'))).toThrow(/path/);
  });

  it('refuses more than 64 operations', () => {
    const deletes = Array.from({ length: 65 }, (_, i) => `*** Delete File: f${i}.txt`);
    expect(() => parsePatch([BEGIN, ...deletes, END].join('\n'))).toThrow(/64/);
  });

  it('refuses a patch larger than 1 MiB', () => {
    const big = `+${'x'.repeat(1024 * 1024)}`;
    expect(() => parsePatch([BEGIN, '*** Add File: big.txt', big, END].join('\n'))).toThrow(/1 MiB/);
  });

  it('does not read blank lines before a file header or End Patch as context', () => {
    const input = [
      BEGIN,
      '*** Update File: a.txt',
      '@@',
      '-x',
      '+y',
      '',
      '*** Update File: b.txt',
      '@@',
      '-p',
      '+q',
      '',
      END,
    ].join('\n');
    const ops = parsePatch(input);
    expect(ops.map((op) => (op.kind === 'update' ? op.hunks[0].lines.length : -1))).toEqual([2, 2]);
  });

  it('reads a long run of blank lines inside a hunk once, as context, in well under a second', () => {
    const blanks = 200_000;
    const input = [BEGIN, '*** Update File: f.txt', '@@', '-x', ...Array(blanks).fill(''), '+y', END].join('\n');
    const started = Date.now();
    const [op] = parsePatch(input);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(op.kind === 'update' && op.hunks[0].lines.length).toBe(blanks + 2);
  });

  it('refuses text after End Patch', () => {
    expect(() => parsePatch([BEGIN, '*** Delete File: a.txt', END, 'trailing'].join('\n'))).toThrow(/text after/);
  });

  it('refuses End of File before any hunk', () => {
    expect(() => parsePatch([BEGIN, '*** Update File: f.txt', '*** End of File', '@@', '-x', '+y', END].join('\n'))).toThrow(
      /before any hunk/,
    );
  });

  it('refuses a hunk line after End of File until a new @@', () => {
    const input = [BEGIN, '*** Update File: f.txt', '@@', '-x', '+y', '*** End of File', '-z', END].join('\n');
    expect(() => parsePatch(input)).toThrow(/after "\*\*\* End of File"/);
  });

  it('refuses an empty hunk, an @@ directly before End Patch', () => {
    expect(() => parsePatch([BEGIN, '*** Update File: f.txt', '@@', END].join('\n'))).toThrow(/hunk has no lines/);
  });

  it('reads a file header with no space, or a tab, after its colon', () => {
    expect(parsePatch([BEGIN, '*** Add File:x', '+a', END].join('\n'))).toEqual([{ kind: 'add', path: 'x', lines: ['a'] }]);
    expect(parsePatch([BEGIN, '*** Delete File:\tx', END].join('\n'))).toEqual([{ kind: 'delete', path: 'x' }]);
    expect(parsePatch([BEGIN, '*** Update File:\tx', '@@', '-a', '+b', END].join('\n'))).toMatchObject([{ kind: 'update', path: 'x' }]);
  });

  it('parses a CRLF patch like the LF patch', () => {
    const lf = [BEGIN, '*** Update File: f.txt', '@@ def f():', '-a', '+b', '*** Delete File: g.txt', END, ''].join('\n');
    expect(parsePatch(lf.replace(/\n/g, '\r\n'))).toEqual(parsePatch(lf));
  });
});
