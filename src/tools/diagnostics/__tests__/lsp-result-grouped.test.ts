import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { formatLspResult } from '../index.js';
import type { LspAggregationResult } from '../lsp-aggregator.js';

const fileA = resolve('proj', 'src', 'a.ts');
const fileB = resolve('proj', 'src', 'b.ts');

function diagnostic(line: number, message: string) {
  return {
    range: { start: { line, character: 0 }, end: { line, character: 4 } },
    severity: 1,
    message,
  };
}

const input: LspAggregationResult = {
  success: false,
  errorCount: 4,
  warningCount: 0,
  filesChecked: 2,
  skippedFiles: [],
  installHints: [],
  diagnostics: [
    { file: fileA, diagnostic: diagnostic(0, 'one') },
    { file: fileA, diagnostic: diagnostic(1, 'two') },
    { file: fileA, diagnostic: diagnostic(2, 'three') },
    { file: fileB, diagnostic: diagnostic(3, 'four') },
  ],
};

describe('formatLspResult with grouped output', () => {
  it('keeps the file heading with the full path on every diagnostic when grouping is off', () => {
    expect(formatLspResult(input).diagnostics).toBe(
      [
        `${fileA}:\nError: one\n  at ${fileA}:1:1-1:5\n\nError: two\n  at ${fileA}:2:1-2:5\n\nError: three\n  at ${fileA}:3:1-3:5`,
        `${fileB}:\nError: four\n  at ${fileB}:4:1-4:5`,
      ].join('\n\n'),
    );
  });

  it('lists each file once and prints only the range under it when grouping is on', () => {
    const text = formatLspResult(input, { grouped: true }).diagnostics;

    expect(text.split(`## ${fileA}`).length - 1).toBe(1);
    expect(text.split(`## ${fileB}`).length - 1).toBe(1);
    expect(text.split(fileA).length - 1).toBe(1);
    expect(text).toBe(
      [
        `## ${fileA}\nError: one\n  at 1:1-1:5\n\nError: two\n  at 2:1-2:5\n\nError: three\n  at 3:1-3:5`,
        `## ${fileB}\nError: four\n  at 4:1-4:5`,
      ].join('\n\n'),
    );
  });
});
