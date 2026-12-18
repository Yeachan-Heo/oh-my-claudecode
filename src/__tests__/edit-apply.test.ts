import { describe, expect, it } from 'vitest';
import {
  applyOps,
  compileFind,
  joinLines,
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
  return joinLines(applyOps(source.lines, parseHashline(body).ops), source.trailingNewline);
}

function findEdit(file: string, input: string): string {
  const source = splitLines(file);
  const [section] = parseInput(input);
  return joinLines(applyOps(source.lines, compileFind(source.lines, parseFind(section.body))), source.trailingNewline);
}

describe('snapshotTag', () => {
  it('is four uppercase hex characters and ignores CRLF line endings', () => {
    expect(snapshotTag('a\nb\n')).toMatch(/^[0-9A-F]{4}$/);
    expect(snapshotTag('a\r\nb\r\n')).toBe(snapshotTag('a\nb\n'));
    expect(snapshotTag('a\nb\n')).not.toBe(snapshotTag('a\nc\n'));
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

  it('refuses an edit that changes nothing with no_change', () => {
    expect(errorCode(() => hashlineOps('1\n2\n3\n', ['PUT 2.=2:', '+2']))).toBe('no_change');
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

  it('replaces every match of a multi-line block with @@:repn', () => {
    expect(findEdit('a\nb\na\nb\n', '@@:open a\n@@:find\na\nb\n@@:repn\nz')).toBe('z\nz\n');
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

  it('matches a literal header row that is escaped with a backslash', () => {
    expect(findEdit('@@:open x\n', '@@:open a\n@@:find\n\\@@:open x\n@@:rep\nQ')).toBe('Q\n');
  });

  it('refuses a find without an action and a find with no lines with parse', () => {
    expect(errorCode(() => parseFind(['@@:open a', '@@:find', 'x']))).toBe('parse');
    expect(errorCode(() => parseFind(['@@:open a', '@@:find', '@@:rep', 'y']))).toBe('parse');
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

  it('refuses text before the first header with parse', () => {
    expect(errorCode(() => parseInput('PUT 1.=1:\n+x'))).toBe('parse');
  });
});
