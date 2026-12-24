import { describe, expect, it } from 'vitest';
import { parseFind, parseHashline, parseInput } from '../../scripts/lib/edit-apply.mjs';
import { editFileTargets, isEditFileTool } from '../../scripts/lib/edit-file-targets.mjs';

// The paths the parser of edit-apply.mjs reads from a valid input: each section's path, then the MV destination of a hashline section.
function parsedTargets(text: string): string[] {
  return parseInput(text).flatMap((section) => {
    if (section.format === 'find') return [parseFind(section.body).path];
    const { mv } = parseHashline(section.body);
    return mv === null ? [section.path] : [section.path, mv];
  });
}

describe('editFileTargets', () => {
  it('names the path of each section and the MV destination of a hashline section', () => {
    expect(editFileTargets('[a.txt#AB12]\nPUT 1.=1:\n+x\nMV "renamed.txt"\n[b.txt#CD34]\nREM')).toEqual(['a.txt', 'renamed.txt', 'b.txt']);
  });

  it('agrees with the section parser on valid multi-section inputs', () => {
    for (const text of [
      '[a.txt#AB12]\nPUT 1.=1:\n+x\nMV new.txt\n[b.txt#CD34]\nREM',
      '@@:open a.txt\n@@:find\nx\n@@:rep\ny\n@@:open b.txt\n@@:find\nz\n@@:rep\nw',
      '@@:open a.txt\n@@:find\nx\n@@:rep\ny\n[b.txt#CD34]\nREM',
      '[a.txt#AB12]\r\nPUT 1.=1:\r\n+x\r\nMV "b c.txt"\r\n',
    ]) {
      expect(editFileTargets(text), text).toEqual(parsedTargets(text));
    }
  });

  it('reads a hashline header after a find section as a header, as the parser does', () => {
    expect(editFileTargets('@@:open a.txt\n@@:find\nx\n@@:rep\ny\n[b.txt#CD34]\nREM')).toEqual(['a.txt', 'b.txt']);
  });

  it('reads a [ row without a # in a find body as text, not as a header', () => {
    expect(editFileTargets('@@:open a.txt\n@@:find\n[src/b.js]\n@@:rep\n[src/c.js]')).toEqual(['a.txt']);
  });

  it('is lenient where the parser throws: a header without ], a ] inside the path, a second MV, an MV in a find body', () => {
    expect(editFileTargets('[a.txt#AB12\nREM')).toEqual(['a.txt']);
    expect(editFileTargets('[a]b.txt#AB12]\nREM')).toEqual(['a]b.txt']);
    expect(editFileTargets('[a.txt#AB12]\nMV one\nMV two\nREM')).toEqual(['a.txt', 'one', 'two']);
    expect(editFileTargets('@@:open a.txt\n@@:find\nx\n@@:rep\nMV zzz')).toEqual(['a.txt']);
  });

  it('names an @@:open after a hashline section', () => {
    expect(editFileTargets('[a.txt#AB12]\nREM\n@@:open b.txt')).toEqual(['a.txt', 'b.txt']);
  });

  it('gives no paths for an empty or a non-string input', () => {
    expect(editFileTargets('')).toEqual([]);
    expect(editFileTargets(undefined as unknown as string)).toEqual([]);
  });

  it('recognises edit_file and its MCP names only', () => {
    expect(isEditFileTool('edit_file')).toBe(true);
    expect(isEditFileTool('mcp__plugin_oh-my-claudecode_t__edit_file')).toBe(true);
    expect(isEditFileTool('edit_file_extra')).toBe(false);
  });
});
