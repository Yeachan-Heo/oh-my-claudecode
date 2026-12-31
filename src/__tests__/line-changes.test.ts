import { describe, expect, it } from 'vitest';
import { changedLines, lineHunks, maskModified, undoHunks, unmaskModified } from '../../scripts/lib/line-changes.mjs';

// Pairs whose lines are distinct within each text, so every block has a single place to go back to. The last pair
// removes a section with the blank line in front of it, so the blank line is part of the removed block.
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
  it('uses the longest common subsequence up to 1,000,000 cells', () => {
    const middle = numbered(999, 'r');
    const before = ['K', ...middle].join('\n');
    const after = [...middle, 'K'].join('\n');
    const hunks = lineHunks(before, after);
    expect(hunks).toEqual([
      { prev: null, removed: ['K'], added: [], next: 'r0' },
      { prev: 'r998', removed: [], added: ['K'], next: null },
    ]);
    expect(undoHunks(after, hunks)).toEqual({ ok: true, text: before });
  });

  it('makes the whole middle one block above 1,000,000 cells', () => {
    const middle = numbered(999, 'r');
    const hunks = lineHunks(['K', ...middle].join('\n'), [...middle, 'K', 'x'].join('\n'));
    expect(hunks).toHaveLength(1);
    expect(hunks[0]?.removed).toHaveLength(1000);
    expect(hunks[0]?.added).toHaveLength(1001);
  });
});

describe('undoHunks', () => {
  it('puts a removed line back after its anchor', () => {
    const hunks = lineHunks('A\n', 'A\nB\n');
    expect(undoHunks('A\nB\nC\n', hunks)).toEqual({ ok: true, text: 'A\nC\n' });
  });

  it('puts a removed line back between its two anchors', () => {
    const hunks = lineHunks('A\nB\nC\n', 'A\nC\n');
    expect(undoHunks('A\nC\nD\n', hunks)).toEqual({ ok: true, text: 'A\nB\nC\nD\n' });
  });

  it('reports a conflict when the added line is gone', () => {
    const hunks = lineHunks('A\n', 'B\n');
    expect(undoHunks('X\n', hunks)).toEqual({ ok: false });
  });

  it('skips a removed line that is already in place', () => {
    const hunks = lineHunks('A\nB\nC\n', 'A\nC\n');
    expect(undoHunks('A\nB\nC\n', hunks)).toEqual({ ok: true, text: 'A\nB\nC\n' });
  });

  it('appends a removed line with no anchor only when appendAtEnd is set', () => {
    const hunks = lineHunks('A\nB\nC\n', 'A\nC\n');
    expect(undoHunks('X\n', hunks)).toEqual({ ok: false });
    expect(undoHunks('X\n', hunks, { appendAtEnd: true })).toEqual({ ok: true, text: 'X\nB\n' });
  });

  it('reports a conflict when a later change moved the added line away from its anchors', () => {
    // The second change rewrites the line of section A that the first change wrote, so nothing marks its place.
    const before = '# A\nstatus: open\n# B\nstatus: done\n';
    const afterFirst = '# A\nstatus: done\n# B\nstatus: done\n';
    const afterSecond = '# A\nstatus: blocked\n# B\nstatus: done\n';
    const firstHunks = lineHunks(before, afterFirst);
    expect(undoHunks(afterSecond, firstHunks)).toEqual({ ok: false });
    expect(undoHunks(afterSecond, lineHunks(afterFirst, afterSecond))).toEqual({ ok: true, text: afterFirst });
    expect(undoHunks(afterFirst, firstHunks)).toEqual({ ok: true, text: before });
  });

  it('puts a removed line back in the second of two sections that both hold it', () => {
    // The removed line also follows the same anchor in the first section, so that copy must not count as the place.
    const steps = ['**Steps:**', '- restart the service', '- check logs'];
    const before = [...steps, ...steps, '- done', ''].join('\n');
    const after = [...steps, '**Steps:**', '- restart the service', '- done', ''].join('\n');
    const hunks = lineHunks(before, after);
    expect(hunks).toEqual([{ prev: '- restart the service', removed: ['- check logs'], added: [], next: '- done' }]);
    expect(undoHunks(after, hunks)).toEqual({ ok: true, text: before });
  });

  it('reports a conflict when an added line repeats after the same anchor', () => {
    // The added line A sits after Y twice in the after text, so the hunk cannot tell which one to undo.
    const before = 'Y\nB\nY\nA';
    const after = 'Y\nA\nY\nA';
    const hunks = lineHunks(before, after);
    expect(hunks).toEqual([{ prev: 'Y', removed: ['B'], added: ['A'], next: 'Y' }]);
    expect(undoHunks(after, hunks)).toEqual({ ok: false });
  });

  it.each(ROUND_TRIP_PAIRS)('undoing the hunks of %j on its after text restores before', (before, after) => {
    expect(undoHunks(after, lineHunks(before, after))).toEqual({ ok: true, text: before });
  });
});

describe('changedLines', () => {
  it('lists removed and added lines in block order with repeats and leaves out empty ones', () => {
    expect(changedLines('a\nb\nb\n', 'a\n')).toEqual({ removed: ['b', 'b'], added: [] });
    expect(changedLines('A\n\nB\n', 'A\nB\n')).toEqual({ removed: [], added: [] });
    expect(changedLines('A\nB\nC\n', 'A\nX\nC\n')).toEqual({ removed: ['B'], added: ['X'] });
  });
});
