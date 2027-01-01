import { describe, expect, it } from 'vitest';
import {
  changedLines,
  lineHunks,
  maskModified,
  undoChange,
  unmaskModified,
  type LineHunk,
} from '../../scripts/lib/line-changes.mjs';

// Pairs whose lines are distinct within each text, so every block has a single place to go back to. The pairs that remove
// a section with the blank line in front of it show that the blank line is part of the removed block, also at the end of
// the text.
const ROUND_TRIP_PAIRS: Array<[string, string]> = [
  ['a\nb\nc', 'a\nc'],
  ['A\n', 'A\nB\n'],
  ['a\nb\nc\nd\ne', 'a\nc\nd\nf\ne'],
  ['x\nA\nB', 'A\nB'],
  ['A\nB', 'C'],
  ['A', ''],
  ['a\nb\nc\n', 'a\nb\nc\nd\n'],
  ['a\nb\n', 'a\nx\nb\n'],
  ['a\nb\nc', 'a\nX\nc'],
  ['a\nb', 'X\nY'],
  ['one\ntwo\nthree\nfour\nfive\n', 'one\n2\nthree\nfour\n5\nsix\n'],
  ['a\nb\nc', 'a\nb'],
  ['a\nb\nc\nd\n', 'a\nd\n'],
  ['- a\n\n## Old\n- rule\n', '- a\n'],
  ['# R\n\n## Old\n- x', '# R\n'],
  ['a\nb\nc', 'b\nc'],
  ['a', 'a\nb\nc'],
];

function numbered(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}`);
}

describe('maskModified and unmaskModified', () => {
  it('leaves a text without a header alone', () => {
    const text = 'Body\nmodified: 2026-12-30\n';
    const masked = maskModified(text);
    expect(masked).toEqual({ text, line: null });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });

  it('leaves a header without a modified line alone', () => {
    const text = '---\nname: notes\n---\nBody\n';
    const masked = maskModified(text);
    expect(masked).toEqual({ text, line: null });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });

  it('does not touch a modified line after the closing fence', () => {
    const text = '---\nname: notes\n---\nmodified: 2026-12-30\n';
    const masked = maskModified(text);
    expect(masked).toEqual({ text, line: null });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });

  it('masks the value of the header line and restores the whole line', () => {
    const text = '---\nname: notes\nmodified: 2026-12-30\n---\nBody\n';
    const masked = maskModified(text);
    expect(masked).toEqual({ text: '---\nname: notes\nmodified: *\n---\nBody\n', line: 'modified: 2026-12-30' });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });

  it('masks only the first modified line of the header', () => {
    const text = '---\nmodified: 1\nmodified: 2\n---\n';
    const masked = maskModified(text);
    expect(masked).toEqual({ text: '---\nmodified: *\nmodified: 2\n---\n', line: 'modified: 1' });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });

  it('keeps CRLF line endings through the mask and back', () => {
    const text = '---\r\nname: notes\r\nmodified: 2026-12-30\r\n---\r\nBody\r\n';
    const masked = maskModified(text);
    expect(masked).toEqual({
      text: '---\r\nname: notes\r\nmodified: *\r\n---\r\nBody\r\n',
      line: 'modified: 2026-12-30\r',
    });
    expect(unmaskModified(masked.text, masked.line)).toBe(text);
  });
});

describe('lineHunks', () => {
  it('gives the index in the text after the change where each block starts', () => {
    expect(lineHunks('A\n', 'A\nB\n')).toEqual([{ at: 1, prev: 'A', removed: [], added: ['B'], next: null }]);
    expect(lineHunks('A\nB\nC\n', 'A\nC\n')).toEqual([{ at: 1, prev: 'A', removed: ['B'], added: [], next: 'C' }]);
  });

  it('leaves out the final empty line of texts that end with a newline', () => {
    expect(lineHunks('## A\n- x\n', '## A\n- x\n\n## B\n- x\n')).toEqual([
      { at: 2, prev: '- x', removed: [], added: ['', '## B', '- x'], next: null },
    ]);
  });

  it('uses the longest common subsequence up to 1,000,000 cells', () => {
    const middle = numbered(999, 'r');
    const before = ['K', ...middle].join('\n');
    const after = [...middle, 'K'].join('\n');
    const hunks = lineHunks(before, after);
    expect(hunks).toEqual([
      { at: 0, prev: null, removed: ['K'], added: [], next: 'r0' },
      { at: 999, prev: 'r998', removed: [], added: ['K'], next: null },
    ]);
    expect(undoChange(after, hunks)).toEqual({ ok: true, text: before });
  });

  it('makes the whole middle one block above 1,000,000 cells', () => {
    const middle = numbered(999, 'r');
    const hunks = lineHunks(['K', ...middle].join('\n'), [...middle, 'K', 'x'].join('\n'));
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.removed).toHaveLength(1000);
    expect(hunks[0]?.added).toHaveLength(1001);
  });
});

describe('undoChange', () => {
  it('puts a removed line back where it stood', () => {
    const hunks = lineHunks('A\nB\nC\n', 'A\nC\n');
    expect(undoChange('A\nC\nD\n', hunks)).toEqual({ ok: true, text: 'A\nB\nC\nD\n' });
  });

  it('puts a removed line back before a line that a later change added at the same place', () => {
    const hunks = lineHunks('A\nB\n', 'A\n');
    const later = [lineHunks('A\n', 'A\nX\n')];
    expect(undoChange('A\nX\n', hunks, later)).toEqual({ ok: true, text: 'A\nB\nX\n' });
  });

  it('reports a chain conflict when the added line is not where the change left it', () => {
    const hunks = lineHunks('A\n', 'B\n');
    expect(undoChange('X\n', hunks)).toEqual({ ok: false, reason: 'chain' });
  });

  it('leaves the text as it is when a later change already took the change back', () => {
    const hunks = lineHunks('A\n', 'A\nB\n');
    const later = [lineHunks('A\nB\n', 'A\n')];
    expect(undoChange('A\n', hunks, later)).toEqual({ ok: true, text: 'A\n' });
  });

  it('takes a change back when the later changes that followed it cancel out on the text', () => {
    // 'B' is added, 'ZZ' replaces it, then 'Q' is added. Taking back 'ZZ' and then 'Q' leaves the text as it was right
    // after 'B', so 'B' is taken back where it stands.
    const t0 = 'A\n';
    const t1 = 'A\nB\n';
    const t2 = 'A\nZZ\n';
    const t3 = 'A\nZZ\nQ\n';
    const t4 = 'A\nB\nQ\n';
    const t5 = 'A\nB\n';
    const later = [lineHunks(t1, t2), lineHunks(t2, t3), lineHunks(t3, t4), lineHunks(t4, t5)];
    expect(undoChange(t5, lineHunks(t0, t1), later)).toEqual({ ok: true, text: 'A\n' });
  });

  it('finds the added line by its place when the same line occurs again', () => {
    const before = 'Y\nB\nY\nA';
    const after = 'Y\nA\nY\nA';
    expect(undoChange(after, lineHunks(before, after))).toEqual({ ok: true, text: before });
  });

  it('reports a later conflict when a later change takes the lines of the change away', () => {
    // The first change sets A to done; the second sets A to blocked, so the first change's line is gone.
    const before = '# A\n\nstatus: open\n\n# B\n\nstatus: done\n';
    const afterFirst = '# A\n\nstatus: done\n\n# B\n\nstatus: done\n';
    const afterSecond = '# A\n\nstatus: blocked\n\n# B\n\nstatus: done\n';
    const firstHunks = lineHunks(before, afterFirst);
    const secondHunks = lineHunks(afterFirst, afterSecond);
    expect(undoChange(afterSecond, firstHunks)).toEqual({ ok: false, reason: 'chain' });
    expect(undoChange(afterSecond, firstHunks, [secondHunks])).toEqual({ ok: false, reason: 'later' });
    expect(undoChange(afterSecond, secondHunks)).toEqual({ ok: true, text: afterFirst });
    expect(undoChange(afterFirst, firstHunks)).toEqual({ ok: true, text: before });
  });

  it('appends a removed block that a later change cut through at the end only when appendAtEnd is set', () => {
    const hunks = lineHunks('A\nB\nC\n', 'A\nC\n');
    const later = [lineHunks('A\nC\n', 'X\n')];
    expect(undoChange('X\n', hunks, later)).toEqual({ ok: false, reason: 'later' });
    expect(undoChange('X\n', hunks, later, { appendAtEnd: true })).toEqual({ ok: true, text: 'X\nB\n' });
    // The later change left X as the last line; a B after it is not the text it wrote, so the history does not match.
    expect(undoChange('X\nB\n', hunks, later, { appendAtEnd: true })).toEqual({ ok: false, reason: 'chain' });
  });

  it('appends a removed block whole at the end when the same lines are there already', () => {
    // The later change replaces the lines on both sides of the removed block, so the block goes to the end, B included.
    const hunks = lineHunks('A\nB\nC\nD\n', 'A\nC\nD\n');
    const later = [lineHunks('A\nC\nD\n', 'Y\nD\n')];
    expect(undoChange('Y\nD\n', hunks, later, { appendAtEnd: true })).toEqual({ ok: true, text: 'Y\nD\nB\n' });
    expect(undoChange('Y\nD\nB\n', hunks, later, { appendAtEnd: true })).toEqual({ ok: true, text: 'Y\nD\nB\nB\n' });
  });

  it('appends a removed block whole at the end, repeated and blank lines included', () => {
    // The first change removes two sections; the second removes the lines around them and writes new ones.
    const t0 = 'P\n## A\n**Steps:**\n- x\n\n## B\n**Steps:**\n- y\nQ\n';
    const t1 = 'P\nQ\n';
    const t2 = 'R\n**Steps:**\n- z\n';
    const hunks = lineHunks(t0, t1);
    const later = [lineHunks(t1, t2)];
    expect(undoChange(t2, hunks, later)).toEqual({ ok: false, reason: 'later' });
    expect(undoChange(t2, hunks, later, { appendAtEnd: true })).toEqual({
      ok: true,
      text: 'R\n**Steps:**\n- z\n## A\n**Steps:**\n- x\n\n## B\n**Steps:**\n- y\n',
    });
  });

  it('puts blocks that later changes moved to one place back in their order', () => {
    // The first change removes X and Y, which sit on both sides of L; the second change removes L.
    const t0 = 'a\nX\nL\nY\nb\n';
    const t1 = 'a\nL\nb\n';
    const t2 = 'a\nb\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({ ok: true, text: 'a\nX\nY\nb\n' });
    // The first change also swaps Y for Z, so after the second change both of its blocks sit at one place.
    const u1 = 'a\nL\nZ\nb\n';
    const u2 = 'a\nZ\nb\n';
    expect(undoChange(u2, lineHunks(t0, u1), [lineHunks(u1, u2)])).toEqual({ ok: true, text: 'a\nX\nY\nb\n' });
  });

  it('moves a removed block past an insertion at its start that repeats the first line of the block', () => {
    // Writing 'x' again after the first 'x' gives the same text as writing it before the block: the block moves past it.
    const t0 = 'a\nc\n';
    const t1 = 'a\nx\ny\nc\n';
    const t2 = 'a\nx\nx\ny\nc\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({ ok: true, text: 'a\nx\nc\n' });
  });

  it('refuses a block that a later insertion cuts through when the inserted line repeats its last line', () => {
    // The inserted 'z' has no place at the edge of the block: it lies between 'x' and 'y', so the block is cut.
    const t0 = 'a\nc\n';
    const t1 = 'a\nx\ny\nz\nc\n';
    const t2 = 'a\nx\nz\ny\nz\nc\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({ ok: false, reason: 'later' });
  });

  it('refuses a removed block whose neighbour line was changed', () => {
    const hunks = lineHunks('a\nb\nc\n', 'a\nc\n');
    expect(undoChange('X\nc\n', hunks)).toEqual({ ok: false, reason: 'chain' });
    expect(undoChange('a\nX\n', hunks)).toEqual({ ok: false, reason: 'chain' });
  });

  it('refuses a block without an index, one past the end, or one after the final line break', () => {
    const noIndex = [{ prev: 'A', removed: ['Z'], added: [], next: null }] as unknown as LineHunk[];
    expect(undoChange('A\n', noIndex)).toEqual({ ok: false, reason: 'chain' });
    const pastEnd: LineHunk[] = [{ at: 5, prev: null, removed: [], added: [], next: null }];
    expect(undoChange('A\n', pastEnd)).toEqual({ ok: false, reason: 'chain' });
    const afterBreak: LineHunk[] = [{ at: 2, prev: 'A', removed: ['X'], added: [], next: null }];
    expect(undoChange('A\n', afterBreak)).toEqual({ ok: false, reason: 'chain' });
    const hunks = lineHunks('A\n', 'A\nB\n');
    expect(undoChange('A\nB\n', hunks, [noIndex])).toEqual({ ok: false, reason: 'chain' });
  });

  it('puts a removed section back in place after a later change edited the line before it', () => {
    const t0 = '## A\n- x\n\n## B\n- x\n';
    const t1 = '## A\n- x\n';
    const t2 = '## A\n- y\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({
      ok: true,
      text: '## A\n- y\n\n## B\n- x\n',
    });
  });

  it('reports a later conflict when a later change edits the section that the change added', () => {
    const t0 = '## A\n- x\n';
    const t1 = '## A\n- x\n\n## B\n- x\n';
    const t2 = '## A\n- x\n\n## B\n- y\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({ ok: false, reason: 'later' });
  });

  it('moves a restored line before a line that a later change removed next to it', () => {
    const t0 = '# T\n\n- a\n- b\n';
    const t1 = '# T\n\n- b\n';
    const t2 = '# T\n- b\n';
    expect(undoChange(t2, lineHunks(t0, t1), [lineHunks(t1, t2)])).toEqual({
      ok: true,
      text: '# T\n- a\n- b\n',
    });
  });

  it('takes back an added line and keeps the lines that later changes wrote around it', () => {
    const t0 = '- a\n- b\n';
    const t1 = '- a\n- b\n- c\n';
    const t2 = '- a\n- b2\n- c\n';
    const t3 = '- a\n- b2\n- c\n- d\n';
    const later = [lineHunks(t1, t2), lineHunks(t2, t3)];
    expect(undoChange(t3, lineHunks(t0, t1), later)).toEqual({ ok: true, text: '- a\n- b2\n- d\n' });
  });

  it('puts a line removed from one of three identical sections back in that section', () => {
    const t0 = ['## A', '**Steps:**', '- restart', '- check', '## B', '**Steps:**', '- restart', '- check'];
    const t1 = ['## A', '**Steps:**', '- restart', '- check', '## B', '**Steps:**', '- check'];
    const text0 = [...t0, '## C', '**Steps:**', '- restart', '- check', ''].join('\n');
    const text1 = [...t1, '## C', '**Steps:**', '- restart', '- check', ''].join('\n');
    expect(undoChange(text1, lineHunks(text0, text1))).toEqual({ ok: true, text: text0 });
  });

  it.each(ROUND_TRIP_PAIRS)('undoing the hunks of %j on its after text restores before', (before, after) => {
    expect(undoChange(after, lineHunks(before, after))).toEqual({ ok: true, text: before });
  });
});

describe('changedLines', () => {
  it('lists removed and added lines in block order with repeats and leaves out empty ones', () => {
    expect(changedLines('a\nb\nb\n', 'a\n')).toEqual({ removed: ['b', 'b'], added: [] });
    expect(changedLines('A\n\nB\n', 'A\nB\n')).toEqual({ removed: [], added: [] });
    expect(changedLines('A\nB\nC\n', 'A\nX\nC\n')).toEqual({ removed: ['B'], added: ['X'] });
  });
});
