import { describe, expect, it } from 'vitest';
import { chunkBlock, formatProgressDraft, progressLines } from '../progress-draft.js';

const toolRow = (n: number, arg: string) => ({ kind: 'tool', tool: 'Bash', arg: `${arg}-${n}` });

describe('progress draft text', () => {
  it('shows the last eight tool lines when a turn has twenty', () => {
    const rows = Array.from({ length: 20 }, (_, i) => toolRow(i + 1, 'npm test'));
    const lines = formatProgressDraft(rows).split('\n');
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('Bash npm test-13');
    expect(lines[7]).toBe('Bash npm test-20');
  });

  it('cuts a 300-character line to 120 characters and keeps the end of the path', () => {
    const path = `${'deep/'.repeat(57)}final/file.ts`;
    expect(`Read ${path}`.length).toBeGreaterThanOrEqual(300);
    const [line] = formatProgressDraft([{ kind: 'tool', tool: 'Read', arg: path }]).split('\n');
    expect(line).toHaveLength(120);
    expect(line.endsWith('final/file.ts')).toBe(true);
    expect(line).toContain('…');
  });

  it('leaves a short line as it is', () => {
    expect(formatProgressDraft([{ kind: 'tool', tool: 'Edit', arg: 'src/a.ts' }])).toBe('Edit src/a.ts');
  });

  it('draws only tool rows; start, end and error rows add no line', () => {
    const rows = [
      { kind: 'start' },
      toolRow(1, 'ls'),
      { kind: 'end', text: 'done' },
      { kind: 'error', error: 'rate_limit' },
    ];
    expect(progressLines(rows)).toEqual(['Bash ls-1']);
  });

  it('returns an empty draft for a turn with no tool rows', () => {
    expect(formatProgressDraft([{ kind: 'start' }])).toBe('');
  });
});

describe('text block chunks', () => {
  it('keeps a short block in one chunk', () => {
    expect(chunkBlock('hello', 4096)).toEqual(['hello']);
  });

  it('splits a fenced block of about 5000 characters for Telegram into two chunks, each with a closed fence', () => {
    const body = Array.from({ length: 52 }, (_, i) => `row ${String(i).padStart(2, '0')} ${'x'.repeat(90)}`).join('\n');
    const block = `\`\`\`\n${body}\n\`\`\``;
    expect(block.length).toBeGreaterThan(5000);
    const chunks = chunkBlock(block, 4096);
    expect(chunks).toHaveLength(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
      expect(chunk.split('\n').filter((line) => line.startsWith('```'))).toHaveLength(2);
    }
  });

  it('keeps a ten-row table in one message when it fits the limit', () => {
    const table = Array.from({ length: 10 }, (_, i) => `| row ${i} | value ${i} |`).join('\n');
    expect(chunkBlock(table, 4096)).toEqual([table]);
  });

  it('does not cut a table that spans the limit', () => {
    const head = 'word '.repeat(200).trimEnd();
    const table = Array.from({ length: 20 }, (_, i) => `| row ${i} | ${'v'.repeat(50)} |`).join('\n');
    const tail = 'tail '.repeat(500).trimEnd();
    const chunks = chunkBlock(`${head}\n${table}\n${tail}`, 2000);
    expect(chunks[0]).not.toContain('| row 0 ');
    const owner = chunks.find((chunk) => chunk.includes('| row 0 '));
    expect(owner).toContain('| row 19 ');
  });
});
