import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  astGrepReplaceTool,
  astGrepSearchTool,
  getFilesForLanguage,
} from '../../tools/ast-tools.js';

let project: string;

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'omc-ast-file-cap-'));
});

afterEach(() => {
  rmSync(project, { recursive: true, force: true });
});

/** Write `count` TypeScript files named f0000.ts, f0001.ts, ... with the same source. */
function writeMany(count: number, source: string): void {
  for (let index = 0; index < count; index += 1) {
    const name = `f${index.toString().padStart(4, '0')}.ts`;
    writeFileSync(join(project, name), source, 'utf-8');
  }
}

async function search(
  pattern: string,
  options: { maxResults?: number } = {},
): Promise<string> {
  const result = await astGrepSearchTool.handler({
    pattern,
    language: 'typescript',
    path: project,
    context: 0,
    ...options,
  });
  return result.content[0]?.text ?? '';
}

async function replace(pattern: string, replacement: string): Promise<string> {
  const result = await astGrepReplaceTool.handler({
    pattern,
    replacement,
    language: 'typescript',
    path: project,
    dryRun: true,
  });
  return result.content[0]?.text ?? '';
}

describe('getFilesForLanguage file cap accounting', () => {
  it('reports how many files exist beyond the cap', () => {
    writeMany(3, 'export const value = 1;\n');

    const capped = getFilesForLanguage(project, 'typescript', 2);

    expect(capped.files).toHaveLength(2);
    expect(capped.totalFiles).toBe(3);
    expect(capped.truncated).toBe(true);
  });

  it('does not mark a complete walk as truncated', () => {
    writeMany(3, 'export const value = 1;\n');

    const complete = getFilesForLanguage(project, 'typescript');
    const unlimited = getFilesForLanguage(project, 'typescript', Number.POSITIVE_INFINITY);

    expect(complete.files).toHaveLength(3);
    expect(complete.totalFiles).toBe(3);
    expect(complete.truncated).toBe(false);
    expect(unlimited.files).toHaveLength(3);
    expect(unlimited.truncated).toBe(false);
  });
});

describe('ast_grep_search file cap reporting', () => {
  it('says the search is incomplete instead of a plain "No matches found"', async () => {
    writeMany(1001, 'export const value = 1;\n');

    const text = await search('eval($X)');

    expect(text).toContain('No matches found for pattern: eval($X)');
    expect(text).toContain('Searched 1000 of 1001 typescript file(s)');
    expect(text).toContain('file limit reached; results may be incomplete');
    expect(text).toContain('Narrow "path" to search the rest.');
  });

  it('keeps the complete-result message for a search under the cap', async () => {
    writeMany(2, 'export const one = foo(1);\n');

    const text = await search('foo($X)');

    expect(text).toContain('Found 2 match(es) in 2 file(s)');
    expect(text).not.toContain('file limit reached');
  });

  it('marks a result cut by maxResults as incomplete', async () => {
    writeMany(25, 'export const one = foo(1);\n');

    const text = await search('foo($X)', { maxResults: 20 });

    expect(text).toContain('Found 20 match(es)');
    expect(text).toContain('Showing the first 20 match(es) (result limit reached; more matches may exist');
    expect(text).toContain('raise maxResults or narrow "path"');
  });

  it('mentions the file cap when matches were found only in the searched files', async () => {
    writeMany(1001, 'export const one = foo(1);\n');

    const text = await search('foo($X)', { maxResults: 5 });

    expect(text).toContain('Found 5 match(es)');
    expect(text).toContain('Searched 1000 of 1001 typescript file(s)');
    expect(text).toContain('file limit reached; results may be incomplete');
  });
});

describe('ast_grep_replace file cap reporting', () => {
  it('says a no-match replace is incomplete instead of a plain "No matches found"', async () => {
    writeMany(1001, 'export const value = 1;\n');

    const text = await replace('foo($A)', 'bar($A)');

    expect(text).toContain('No matches found for pattern: foo($A)');
    expect(text).toContain('Searched 1000 of 1001 typescript file(s)');
    expect(text).toContain('file limit reached; results may be incomplete');
    expect(text).toContain('Narrow "path" to search the rest.');
  });

  it('mentions the file cap when replacements were made in the searched files', async () => {
    writeMany(1001, 'export const one = foo(1);\n');

    const text = await replace('foo($A)', 'bar($A)');

    expect(text).toContain('Found 1000 replacement(s)');
    expect(text).toContain('Searched 1000 of 1001 typescript file(s)');
    expect(text).toContain('file limit reached; results may be incomplete');
    expect(text).toContain('To apply changes, run with dryRun: false');
  });
});