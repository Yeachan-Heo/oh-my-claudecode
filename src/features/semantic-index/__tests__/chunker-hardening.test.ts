import { describe, expect, it, vi } from 'vitest';
import { chunkSource } from '../chunker.js';

// An ast-grep build without the Python grammar: the parser call would throw.
vi.mock('../../../tools/ast-tools.js', () => ({
  getSgModule: async () => ({
    Lang: {},
    parse: () => {
      throw new Error('no grammar');
    },
  }),
}));

describe('chunkSource', () => {
  it('cuts a file whose language has no grammar at line breaks, and keeps the file exact', async () => {
    const content = Array.from({ length: 60 }, (_, i) => `line ${i} ${'x'.repeat(50)}`).join('\n');
    const chunks = await chunkSource('module.py', content);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
    for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(1000);
  });

  it('does not split a surrogate pair where a long line is cut', async () => {
    const content = `${'a'.repeat(999)}\u{1F600}tail`;
    const chunks = await chunkSource('notes.md', content);

    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
    for (const chunk of chunks) expect(chunk.text).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it('starts a new chunk rather than splitting a pair when one unit of room is left', async () => {
    const content = `${'a'.repeat(998)}\n${'\u{1F600}'.repeat(600)}\n`;
    const chunks = await chunkSource('notes.md', content);

    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
    for (const chunk of chunks) {
      expect(chunk.text).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(chunk.text).not.toMatch(/^[\uDC00-\uDFFF]/);
    }
  });
});
