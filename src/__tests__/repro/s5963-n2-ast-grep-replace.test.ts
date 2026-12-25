import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { astGrepReplaceTool } from '../../tools/ast-tools.js';

// Repro for ast_grep_replace on origin/dev. Each test works in its own temporary git repo.
describe('ast_grep_replace repro (s5963-n2)', () => {
  let base: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    base = realpathSync(mkdtempSync(join(tmpdir(), 's5963-n2-ast-')));
    execFileSync('git', ['init', '-q', base]);
    mkdirSync(join(base, 'src'));
    process.chdir(base);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const replace = async (path: string): Promise<string> => {
    const result = await astGrepReplaceTool.handler({
      pattern: 'foo($A)',
      replacement: 'bar($A)',
      language: 'typescript',
      path,
      dryRun: false,
    });
    return result.content[0]?.text ?? '';
  };

  it('[D01530] a repo with more than 1000 TypeScript files is not reported as applied while some files stay unchanged', async () => {
    const names: string[] = [];
    for (let i = 0; i < 1001; i++) {
      const name = join(base, 'src', `f${String(i).padStart(4, '0')}.ts`);
      writeFileSync(name, 'foo(1);\n');
      names.push(name);
    }

    const text = await replace('src');
    const unchanged = names.filter((name) => readFileSync(name, 'utf-8').includes('foo(1)'));
    const claimsApplied = text.includes('CHANGES APPLIED');

    expect(
      unchanged.length > 0 && claimsApplied,
      `${unchanged.length} matching file(s) left unchanged while the output says CHANGES APPLIED`,
    ).toBe(false);
  }, 120_000);

  it('[D01532] a file ignored by git is not rewritten by a repo-wide replace', async () => {
    writeFileSync(join(base, '.gitignore'), 'src/ignored.ts\n');
    writeFileSync(join(base, 'src', 'tracked.ts'), 'foo(1);\n');
    writeFileSync(join(base, 'src', 'ignored.ts'), 'foo(2);\n');

    await replace('src');

    // Sanity: the tool does rewrite the tracked file, so the ignored one is not left unchanged by accident.
    expect(readFileSync(join(base, 'src', 'tracked.ts'), 'utf-8')).toContain('bar(1)');
    expect(readFileSync(join(base, 'src', 'ignored.ts'), 'utf-8')).toBe('foo(2);\n');
  });

  it('[D01534] a latin-1 file is not rewritten as UTF-8 with its non-ASCII byte lost', async () => {
    const file = join(base, 'src', 'latin.ts');
    writeFileSync(
      file,
      Buffer.concat([Buffer.from('const label = "caf'), Buffer.from([0xe9]), Buffer.from('";\nfoo(1);\n')]),
    );

    await replace('src/latin.ts');

    const after = readFileSync(file);
    // The byte 0xE9 must survive, and no UTF-8 replacement character (EF BF BD) may replace it.
    expect(after.includes(Buffer.from([0xe9]))).toBe(true);
    expect(after.includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(false);
  });
});
