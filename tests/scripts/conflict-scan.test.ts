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

  it('does not open a block on an opener with no space after the prefix, or one that is indented', () => {
    // Each negative is a complete block shape, so only the marker check decides whether it counts.
    expect(scanConflictLines(['<<<<<<<HEAD', 'x', '=======', 'y', '>>>>>>> f'], 1)).toEqual([]);
    expect(scanConflictLines(['  <<<<<<< HEAD', 'x', '=======', 'y', '>>>>>>> f'], 1)).toEqual([]);
  });

  it('keeps content lines that look like markers inside the block', () => {
    const lines = ['<<<<<<< HEAD', 'ours', '=======x', '=======', 'theirs', '>>>>>>>x', '>>>>>>> feature'];
    const [block] = scanConflictLines(lines, 1);
    expect(block.endLine).toBe(7);
    expect(block.oursLines).toEqual(['ours', '=======x']);
    expect(block.theirsLines).toEqual(['theirs', '>>>>>>>x']);
  });

  it('restarts the block at a second opener and drops the fragment before it', () => {
    const blocks = scanConflictLines(['<<<<<<< A', 'x', '<<<<<<< B', 'y', '=======', 'z', '>>>>>>> C'], 1);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({ startLine: 3, oursLabel: 'B', oursLines: ['y'], theirsLines: ['z'] });
  });

  it('drops a fragment closed before its separator and keeps the full block after it', () => {
    const lines = ['<<<<<<< A', 'x', '>>>>>>> B', '<<<<<<< C', 'y', '=======', 'z', '>>>>>>> D'];
    expect(scanConflictLines(lines, 1)).toEqual([
      expect.objectContaining({ startLine: 4, endLine: 8, oursLines: ['y'], theirsLines: ['z'] }),
    ]);
  });

  it('rejects a block whose base marker comes after the separator', () => {
    // A second separator follows the late base marker, so only the phase guard can reject the block: without it the scanner
    // would read the base section and then close the block in the wrong phase.
    expect(scanConflictLines(['<<<<<<< A', 'o', '=======', 't', '|||||||', 'b', '=======', 'u', '>>>>>>> B'], 1)).toEqual([]);
  });

  it('rejects a block with a second base marker', () => {
    expect(scanConflictLines(['<<<<<<< A', 'o', '|||||||', 'b', '|||||||', 'c', '=======', 't', '>>>>>>> B'], 1)).toEqual([]);
  });

  it('rejects a block with a second separator', () => {
    expect(scanConflictLines(['<<<<<<< A', 'o', '=======', 't', '=======', 'u', '>>>>>>> B'], 1)).toEqual([]);
  });

  it('rejects a block closed in the base section', () => {
    expect(scanConflictLines(['<<<<<<< A', 'o', '|||||||', 'b', '>>>>>>> B'], 1)).toEqual([]);
  });

  it('leaves the labels out of markers written without one', () => {
    const [block] = scanConflictLines(['<<<<<<<', 'o', '|||||||', 'b', '=======', 't', '>>>>>>>'], 1);
    expect(block).toMatchObject({ startLine: 1, baseLine: 3, separatorLine: 5, endLine: 7 });
    expect(block.oursLabel).toBeUndefined();
    expect(block.baseLabel).toBeUndefined();
    expect(block.theirsLabel).toBeUndefined();
  });

  it('returns no blocks for empty input and keeps a block with empty sides', () => {
    expect(scanConflictLines([], 1)).toEqual([]);
    expect(scanConflictLines(['<<<<<<< A', '=======', '>>>>>>> B'], 1)).toEqual([
      expect.objectContaining({ oursLines: [], theirsLines: [] }),
    ]);
  });

  it('returns two blocks in file order', () => {
    const lines = ['<<<<<<< A', 'x', '=======', 'y', '>>>>>>> B', 'between', '<<<<<<< C', 'z', '=======', 'w', '>>>>>>> D'];
    expect(scanConflictLines(lines, 1).map((b) => [b.startLine, b.endLine])).toEqual([
      [1, 5],
      [7, 11],
    ]);
  });
});
