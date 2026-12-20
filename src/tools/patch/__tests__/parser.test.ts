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
});
