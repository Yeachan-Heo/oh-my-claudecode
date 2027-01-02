import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  astGrepReplaceTool,
  astGrepSearchTool,
  getFilesForLanguage,
  type AstToolRunOptions,
  type WalkLimit,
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
  runOptions: AstToolRunOptions = {},
): Promise<string> {
  const result = await astGrepSearchTool.handler(
    {
      pattern,
      language: 'typescript',
      path: project,
      context: 0,
      ...options,
    },
    runOptions,
  );
  return result.content[0]?.text ?? '';
}

async function replace(
  pattern: string,
  replacement: string,
  runOptions: AstToolRunOptions = {},
  dryRun = true,
): Promise<string> {
  const result = await astGrepReplaceTool.handler(
    {
      pattern,
      replacement,
      language: 'typescript',
      path: project,
      dryRun,
    },
    runOptions,
  );
  return result.content[0]?.text ?? '';
}

describe('getFilesForLanguage listing limits', () => {
  it('returns every matching file rather than stopping at 1,000', () => {
    writeMany(1001, 'export const value = 1;\n');

    const complete = getFilesForLanguage(project, 'typescript');

    expect(complete.files).toHaveLength(1001);
    expect(complete.truncated).toBe(false);
  });

  it('marks the listing truncated when the walk deadline has passed', () => {
    writeMany(3, 'export const value = 1;\n');
    const limit: WalkLimit = {
      deadline: Date.now() - 1,
      maxEntries: Number.POSITIVE_INFINITY,
      seen: 0,
    };

    const capped = getFilesForLanguage(project, 'typescript', limit);

    expect(capped.files).toHaveLength(0);
    expect(capped.truncated).toBe(true);
    expect(limit.stopped).toBe(true);
  });
});

describe('ast_grep_search time budget reporting', () => {
  it('searches more than 1,000 files without a file cap notice', async () => {
    writeMany(1001, 'export const value = 1;\n');

    const text = await search('eval($X)');

    expect(text).toContain('No matches found for pattern: eval($X)');
    expect(text).toContain(`Searched 1001 typescript file(s) in ${project}`);
    expect(text).not.toContain('file limit reached');
    expect(text).not.toContain('time limit reached');
  });

  it('keeps the complete-result message for a search that fits the budget', async () => {
    writeMany(2, 'export const one = foo(1);\n');

    const text = await search('foo($X)');

    expect(text).toContain('Found 2 match(es) in 2 file(s)');
    expect(text).not.toContain('time limit reached');
  });

  it('yields to the event loop during a long search and keeps the result', async () => {
    writeMany(60, 'export const value = 1;\n');
    // Counts the event-loop turns that run while the search works. The first turn is queued before the search starts.
    let turns = 0;
    let searching = true;
    const turn = (): void => {
      turns += 1;
      if (searching) setImmediate(turn);
    };
    setImmediate(turn);
    // Every clock read of the search, including the reads of the file walk, which is synchronous.
    const turnsAtRead: number[] = [];
    let text = '';
    try {
      const result = await astGrepSearchTool.handler(
        { pattern: 'eval($X)', language: 'typescript', path: project, context: 0 },
        {
          now: () => {
            turnsAtRead.push(turns);
            return Date.now();
          },
        },
      );
      text = result.content[0]?.text ?? '';
    } finally {
      searching = false;
    }

    expect(new Set(turnsAtRead).size).toBeGreaterThan(1);
    expect(text).toContain('No matches found for pattern: eval($X)');
    expect(text).toContain(`Searched 60 typescript file(s) in ${project}`);
  });

  it('marks a result cut by maxResults as incomplete without claiming a time limit', async () => {
    writeMany(25, 'export const one = foo(1);\n');

    const text = await search('foo($X)', { maxResults: 20 });

    expect(text).toContain('Found 20 match(es)');
    expect(text).toContain('Showing the first 20 match(es) (result limit reached; more matches may exist');
    expect(text).toContain('raise maxResults or narrow "path"');
    expect(text).not.toContain('time limit reached');
  });

  it('reports partial results when the time budget stops the file scan', async () => {
    writeMany(3, 'export const one = foo(1);\n');

    // Calibrate how many clock reads one complete search of these files makes,
    // then let the clock pass the deadline at the last file check.
    let calls = 0;
    await search('foo($X)', {}, { now: () => { calls += 1; return 0; } });

    let ticks = 0;
    const text = await search('foo($X)', {}, {
      timeBudgetMs: 1000,
      now: () => (ticks += 1) < calls ? 0 : 1001,
    });

    expect(text).toContain('Found 2 match(es) in 2 file(s)');
    expect(text).toContain(`Searched 2 of 3 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
    expect(text).toContain('Narrow "path" to search the rest.');
  });

  it('reports the time limit when the walk stops before listing any files', async () => {
    writeMany(2, 'export const value = 1;\n');
    let ticks = 0;

    const text = await search('eval($X)', {}, {
      timeBudgetMs: 1000,
      now: () => (ticks += 1) === 1 ? 0 : 1001,
    });

    expect(text).toContain(`No typescript files found in ${project}`);
    expect(text).toContain(`Searched 0 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
    expect(text).toContain('Narrow "path" to search the rest.');
  });

  it('gives the listing half the budget, so a walk cut short still searches the files it listed', async () => {
    writeMany(3, 'export const value = 1;\n');
    // Clock reads: the start, the directory, the first entry (listed), then the second entry, which is past the listing half.
    let ticks = 0;

    const text = await search('foo($X)', {}, {
      timeBudgetMs: 1000,
      now: () => ((ticks += 1) <= 3 ? 0 : 600),
    });

    expect(text).toContain(`Searched 1 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
    expect(text).not.toContain('No typescript files found');
  });
});

describe('ast_grep_replace time budget reporting', () => {
  it('replaces across more than 1,000 files without a file cap notice', async () => {
    writeMany(1001, 'export const one = foo(1);\n');

    const text = await replace('foo($A)', 'bar($A)');

    expect(text).toContain('Found 1001 replacement(s) in 1001 file(s)');
    expect(text).not.toContain('file limit reached');
    expect(text).not.toContain('time limit reached');
    expect(text).toContain('To apply changes, run with dryRun: false');
  });

  it('reports a no-match replace over more than 1,000 files as complete', async () => {
    writeMany(1001, 'export const value = 1;\n');

    const text = await replace('foo($A)', 'bar($A)');

    expect(text).toContain('No matches found for pattern: foo($A)');
    expect(text).toContain(`Searched 1001 typescript file(s) in ${project}`);
    expect(text).not.toContain('file limit reached');
    expect(text).not.toContain('time limit reached');
  });

  it('mentions the time limit when replacements stop partway through the files', async () => {
    writeMany(3, 'export const one = foo(1);\n');

    let calls = 0;
    await replace('foo($A)', 'bar($A)', { now: () => { calls += 1; return 0; } });

    let ticks = 0;
    const text = await replace('foo($A)', 'bar($A)', {
      timeBudgetMs: 1000,
      now: () => (ticks += 1) < calls ? 0 : 1001,
    });

    expect(text).toContain('Found 2 replacement(s) in 2 file(s)');
    expect(text).toContain(`Searched 2 of 3 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
    expect(text).toContain('Narrow "path" to search the rest.');
    expect(text).toContain('To apply changes, run with dryRun: false');
  });

  it('gives the listing half the budget in a replace too', async () => {
    writeMany(3, 'export const value = 1;\n');
    let ticks = 0;

    const text = await replace('foo($A)', 'bar($A)', {
      timeBudgetMs: 1000,
      now: () => ((ticks += 1) <= 3 ? 0 : 600),
    });

    expect(text).toContain(`Searched 1 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
  });

  it('lists 50 changes and counts every change in the footer', async () => {
    writeMany(60, 'export const one = foo(1);\n');

    const text = await replace('foo($A)', 'bar($A)');

    expect(text).toContain('Found 60 replacement(s) in 60 file(s)');
    expect(text.split('\n  - foo(').length - 1).toBe(50);
    expect(text).toContain('... and 10 more changes');
  });

  it('marks an apply that the time limit cut short PARTIALLY APPLIED and counts the files left unchanged', async () => {
    writeMany(3, 'export const one = foo(1);\n');
    // A complete apply makes the clock reads that the interrupted one makes up to its last file check.
    let calls = 0;
    await replace('foo($A)', 'bar($A)', { now: () => { calls += 1; return 0; } }, false);
    writeMany(3, 'export const one = foo(1);\n');

    let ticks = 0;
    const text = await replace('foo($A)', 'bar($A)', {
      timeBudgetMs: 1000,
      now: () => (ticks += 1) < calls ? 0 : 1001,
    }, false);

    expect(text).toContain('PARTIALLY APPLIED');
    expect(text).not.toContain('CHANGES APPLIED');
    expect(text).toContain('Found 2 replacement(s) in 2 file(s)');
    expect(text).toContain(`Searched 2 of 3 typescript file(s) in ${project} (time limit reached; results may be incomplete)`);
    expect(text).toContain('Left unchanged 1 of 3 file(s)');
    const contents = readdirSync(project).map((name) => readFileSync(join(project, name), 'utf-8'));
    expect(contents.filter((content) => content.includes('bar(1)'))).toHaveLength(2);
    expect(contents.filter((content) => content.includes('foo(1)'))).toHaveLength(1);
  });

  it('does not count a file the scan reached without a match as left unchanged', async () => {
    // One file matches and two do not. Whatever order the files are listed in, the cut-off leaves one file unreached.
    const write = (): void => {
      writeFileSync(join(project, 'f0000.ts'), 'export const one = foo(1);\n', 'utf-8');
      writeFileSync(join(project, 'f0001.ts'), 'export const value = 1;\n', 'utf-8');
      writeFileSync(join(project, 'f0002.ts'), 'export const value = 2;\n', 'utf-8');
    };
    write();
    let calls = 0;
    await replace('foo($A)', 'bar($A)', { now: () => { calls += 1; return 0; } }, false);
    write();

    let ticks = 0;
    const text = await replace('foo($A)', 'bar($A)', {
      timeBudgetMs: 1000,
      now: () => (ticks += 1) < calls ? 0 : 1001,
    }, false);

    expect(text).toContain('PARTIALLY APPLIED');
    expect(text).toContain(`Searched 2 of 3 typescript file(s) in ${project}`);
    expect(text).toContain('Left unchanged 1 of 3 file(s)');
    expect(text).not.toContain('Left unchanged 2 of 3');
  });

  it('says the listing was cut short instead of giving a total when the walk stops an apply', async () => {
    writeMany(3, 'export const one = foo(1);\n');
    // The walk stops after its first entry, so one file is listed, searched and changed.
    let ticks = 0;
    const text = await replace('foo($A)', 'bar($A)', {
      timeBudgetMs: 1000,
      now: () => ((ticks += 1) <= 3 ? 0 : 600),
    }, false);

    expect(text).toContain('PARTIALLY APPLIED');
    expect(text).toContain('The listing was cut short');
    expect(text).not.toMatch(/Left unchanged \d+ of \d+/);
    const contents = readdirSync(project).map((name) => readFileSync(join(project, name), 'utf-8'));
    expect(contents.filter((content) => content.includes('bar(1)'))).toHaveLength(1);
  });
});
