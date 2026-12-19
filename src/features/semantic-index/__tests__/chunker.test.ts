import { describe, expect, it } from 'vitest';
import { chunkSource, CHUNK_MAX_CHARS, CHUNK_MIN_CHARS } from '../chunker.js';

/** A function declaration of about `length` characters, written over several lines. */
function fn(name: string, length: number): string {
  const head = `export function ${name}(input: string): string {\n`;
  const tail = '}\n';
  const bodyLine = '  const value = input.trim().toLowerCase();\n';
  const lines = Math.max(1, Math.ceil((length - head.length - tail.length) / bodyLine.length));
  return head + bodyLine.repeat(lines) + tail;
}

const PAD = 'x'.repeat(120);

describe('chunkSource', () => {
  it('keeps every chunk between 100 and 1000 characters except the last, and loses no text', async () => {
    const content = Array.from({ length: 30 }, (_, i) => fn(`handler${i}`, 150 + (i * 97) % 900)).join('\n');
    const chunks = await chunkSource('src/handlers.ts', content);

    expect(chunks.length).toBeGreaterThan(3);
    chunks.slice(0, -1).forEach((chunk) => {
      expect(chunk.text.length).toBeGreaterThanOrEqual(CHUNK_MIN_CHARS);
      expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
    });
    expect(chunks[chunks.length - 1].text.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
  });

  it('starts a new chunk at a declaration once the current chunk has at least 100 characters', async () => {
    const first = fn('login', 300);
    const second = fn('verifyToken', 300);
    const chunks = await chunkSource('src/auth.ts', first + second);

    expect(chunks).toHaveLength(2);
    expect(chunks[0].startLine).toBe(1);
    expect(chunks[0].endLine).toBe(first.split('\n').length - 1);
    expect(chunks[1].startLine).toBe(chunks[0].endLine + 1);
    expect(chunks[1].text).toContain('verifyToken');
  });

  it('merges short declarations into one chunk while it is under 100 characters', async () => {
    const content = 'function f1() { return 1 }\nfunction f2() { return 2 }\nfunction f3() { return 3 }\n';
    const chunks = await chunkSource('src/tiny.ts', content);

    expect(chunks).toEqual([{ startLine: 1, endLine: 3, text: content }]);
  });

  it('splits a line longer than 1000 characters into pieces of at most 1000 characters on the same line', async () => {
    const content = `const secret = "${'x'.repeat(2500)}";\n`;
    const chunks = await chunkSource('src/long.ts', content);

    expect(chunks.length).toBeGreaterThanOrEqual(3);
    chunks.forEach((chunk) => {
      expect(chunk.text.length).toBeLessThanOrEqual(CHUNK_MAX_CHARS);
      expect(chunk.startLine).toBe(1);
      expect(chunk.endLine).toBe(1);
    });
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
  });

  it('cuts markdown into contiguous line windows', async () => {
    const content = Array.from({ length: 60 }, (_, i) => `Line ${i + 1} of the notes, padded to forty chars.`).join('\n');
    const chunks = await chunkSource('docs/notes.md', content);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0].startLine).toBe(1);
    for (let i = 1; i < chunks.length; i++) {
      // Each window starts on the line after the previous one ends: no line is cut and none is repeated.
      expect(chunks[i].startLine).toBe(chunks[i - 1].endLine + 1);
      expect(chunks[i].text.startsWith(`Line ${chunks[i].startLine} `)).toBe(true);
    }
    expect(chunks[chunks.length - 1].endLine).toBe(60);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
  });

  it('starts the next chunk at a line that does not fit the rest of the current one', async () => {
    const content = `${'a'.repeat(600)}\n${'b'.repeat(600)}\n`;
    const chunks = await chunkSource('notes.txt', content);

    expect(chunks).toEqual([
      { startLine: 1, endLine: 1, text: `${'a'.repeat(600)}\n` },
      { startLine: 2, endLine: 2, text: `${'b'.repeat(600)}\n` },
    ]);
  });

  it('ends a chunk exactly at CHUNK_MAX_CHARS and starts the next line in a new chunk', async () => {
    const first = `${'a'.repeat(500)}\n`;
    const second = `${'b'.repeat(CHUNK_MAX_CHARS - first.length - 1)}\n`;
    const third = `${'c'.repeat(10)}\n`;
    const chunks = await chunkSource('notes.txt', first + second + third);

    expect(chunks).toEqual([
      { startLine: 1, endLine: 2, text: first + second },
      { startLine: 3, endLine: 3, text: third },
    ]);
    expect(chunks[0].text.length).toBe(CHUNK_MAX_CHARS);
  });

  it('returns no chunks for an empty file', async () => {
    expect(await chunkSource('src/empty.ts', '')).toEqual([]);
  });

  it.each([
    ['src/a.js', (n: string) => `function ${n}() {\n  const pad = "${PAD}";\n}\n`],
    ['src/a.py', (n: string) => `def ${n}():\n    pad = "${PAD}"\n`],
    ['src/a.go', (n: string) => `func ${n}() {\n\tpad := "${PAD}"\n}\n`],
    ['src/a.rs', (n: string) => `fn ${n}() {\n    let pad = "${PAD}";\n}\n`],
    ['src/A.java', (n: string) => `class ${n[0].toUpperCase()}${n.slice(1)} {\n  String pad = "${PAD}";\n}\n`],
  ])('starts a chunk at the declarations of %s', async (path, declaration) => {
    const first = declaration('a');
    const content = first + declaration('b');
    const chunks = await chunkSource(path, content);
    // The first declaration is past the 100-character minimum, so the second declaration starts a new chunk.
    const secondStart = first.split('\n').length;

    expect(chunks.some((chunk) => chunk.startLine === secondStart)).toBe(true);
    expect(chunks.map((chunk) => chunk.text).join('')).toBe(content);
  });
});
