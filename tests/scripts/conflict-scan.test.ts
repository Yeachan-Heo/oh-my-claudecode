// Behaviour of scripts/lib/conflict-scan.mjs: the blocks of git merge conflicts in a list of lines. A block needs its opening
// marker, its separator and its closing marker; a 3-way block also has a base section. Markers are matched at column 0 only.
import { describe, expect, it } from 'vitest';
import { scanConflictLines } from '../../scripts/lib/conflict-scan.mjs';

describe('scanConflictLines', () => {
  it('returns a 2-way block with its line numbers, labels and sides', () => {
    const lines = ['a', '<<<<<<< HEAD', 'ours 1', '=======', 'theirs 1', '>>>>>>> feature', 'b'];
    expect(scanConflictLines(lines, 1)).toEqual([
      {
        startLine: 2,
        separatorLine: 4,
        endLine: 6,
        oursLabel: 'HEAD',
        theirsLabel: 'feature',
        oursLines: ['ours 1'],
        theirsLines: ['theirs 1'],
      },
    ]);
  });

  it('reads the base section of a diff3 block', () => {
    const lines = ['<<<<<<< HEAD', 'ours', '||||||| base', 'base 1', 'base 2', '=======', 'theirs', '>>>>>>> feature'];
    const [block] = scanConflictLines(lines, 1);
    expect(block.baseLine).toBe(3);
    expect(block.baseLabel).toBe('base');
    expect(block.baseLines).toEqual(['base 1', 'base 2']);
    expect(block.theirsLines).toEqual(['theirs']);
  });

  it('leaves the base section out of a 2-way block', () => {
    const [block] = scanConflictLines(['<<<<<<< HEAD', 'ours', '=======', 'theirs', '>>>>>>> feature'], 1);
    expect(block.baseLines).toBeUndefined();
    expect(block.baseLine).toBeUndefined();
  });

  it('numbers the lines from firstLineNumber', () => {
    const [block] = scanConflictLines(['<<<<<<< HEAD', '=======', '>>>>>>> feature'], 200);
    expect([block.startLine, block.separatorLine, block.endLine]).toEqual([200, 201, 202]);
  });

  it('does not count an opener that is never closed', () => {
    expect(scanConflictLines(['<<<<<<< HEAD', 'ours', '=======', 'theirs'], 1)).toEqual([]);
  });

  it('does not count a separator without an opener', () => {
    expect(scanConflictLines(['=======', 'theirs', '>>>>>>> feature'], 1)).toEqual([]);
  });

  it('matches markers at column 0 with the exact prefix and a space or the end of the line', () => {
    const lines = ['<<<<<<<HEAD', '  <<<<<<< HEAD', '<<<<<<< HEAD', 'ours', '=======x', '=======', 'theirs', '>>>>>>>x', '>>>>>>> feature'];
    const blocks = scanConflictLines(lines, 1);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].startLine).toBe(3);
    expect(blocks[0].endLine).toBe(9);
    expect(blocks[0].oursLines).toEqual(['ours', '=======x']);
    expect(blocks[0].theirsLines).toEqual(['theirs', '>>>>>>>x']);
  });

  it('returns two blocks in file order', () => {
    const lines = ['<<<<<<< A', 'x', '=======', 'y', '>>>>>>> B', 'between', '<<<<<<< C', 'z', '=======', 'w', '>>>>>>> D'];
    expect(scanConflictLines(lines, 1).map((b) => [b.startLine, b.endLine])).toEqual([
      [1, 5],
      [7, 11],
    ]);
  });
});
