import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { astGrepReplaceTool, astGrepSearchTool } from '../../tools/ast-tools.js';

const SOURCE = 'const one = foo(1);\nconst two = foo(2);\n';

let project: string;
const originalSwitch = process.env.OMC_GROUPED_OUTPUT;

function setSwitch(value: '0' | '1'): void {
  process.env.OMC_GROUPED_OUTPUT = value;
}

function writeSource(relativePath: string, source: string): string {
  const file = join(project, relativePath);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, source, 'utf-8');
  return file;
}

async function search(pattern: string, path = project): Promise<string> {
  const result = await astGrepSearchTool.handler({ pattern, language: 'typescript', path, context: 0 });
  return result.content[0]?.text ?? '';
}

async function replace(
  pattern: string,
  replacement: string,
  path = project,
): Promise<string> {
  const result = await astGrepReplaceTool.handler({ pattern, replacement, language: 'typescript', path, dryRun: true });
  return result.content[0]?.text ?? '';
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), 'omc-ast-grouped-'));
  // The tools group paths under the working directory's root; a plain
  // directory outside git makes that root the directory itself.
  vi.spyOn(process, 'cwd').mockReturnValue(project);
});

afterEach(() => {
  if (originalSwitch === undefined) {
    delete process.env.OMC_GROUPED_OUTPUT;
  } else {
    process.env.OMC_GROUPED_OUTPUT = originalSwitch;
  }
  vi.restoreAllMocks();
  rmSync(project, { recursive: true, force: true });
});

describe('ast_grep_search output with OMC_GROUPED_OUTPUT', () => {
  it('keeps the path line before each match when the switch is off', async () => {
    setSwitch('0');
    const file = writeSource('src/a.ts', SOURCE);

    const text = await search('foo($X)');

    expect(text).toBe(
      `Found 2 match(es) in 1 file(s)\nPattern: foo($X)\n\n` +
        `${file}:1\n>    1: const one = foo(1);` +
        `\n\n---\n\n` +
        `${file}:2\n>    2: const two = foo(2);`,
    );
  });

  it('groups matches under the file heading and drops the path line when the switch is on', async () => {
    setSwitch('1');
    writeSource('src/a.ts', SOURCE);

    const text = await search('foo($X)');

    expect(text).toBe(
      `Found 2 match(es) in 1 file(s)\nPattern: foo($X)\n\n` +
        `Root: ${project}\n\n# src/\n\n## a.ts\n` +
        '>    1: const one = foo(1);\n\n>    2: const two = foo(2);',
    );
  });

  it('is shorter with the switch on than with it off for the same matches', async () => {
    writeSource('src/a.ts', SOURCE);
    setSwitch('0');
    const off = await search('foo($X)');
    setSwitch('1');
    const on = await search('foo($X)');

    expect(on.length).toBeLessThan(off.length);
  });

  it('shows a file outside the working directory under its absolute path', async () => {
    const project2 = join(project, 'project');
    mkdirSync(project2);
    vi.spyOn(process, 'cwd').mockReturnValue(project2);
    const outside = writeSource('other/x.ts', SOURCE);
    setSwitch('1');

    const text = await search('foo($X)', join(project, 'other'));

    expect(text).toContain(`## ${outside}\n>    1: const one = foo(1);`);
    expect(text).not.toContain('# other/');
  });
});

describe('ast_grep_replace list with OMC_GROUPED_OUTPUT', () => {
  it('lists each change with its path when the switch is off', async () => {
    setSwitch('0');
    const file = writeSource('src/a.ts', SOURCE);

    const text = await replace('foo($X)', 'bar($X)');

    expect(text).toBe(
      `DRY RUN (no changes applied)\n\nFound 2 replacement(s) in 1 file(s)\nPattern: foo($X)\nReplacement: bar($X)\n\n` +
        `${file}:2\n  - foo(2)\n  + bar(2)\n\n${file}:1\n  - foo(1)\n  + bar(1)` +
        `\n\nTo apply changes, run with dryRun: false`,
    );
  });

  it('shows one heading per file with a line, minus and plus block per change when the switch is on', async () => {
    setSwitch('1');
    writeSource('src/a.ts', 'foo(1);\nfoo(2);\n');
    writeSource('src/b.ts', 'foo(3);\n');

    const text = await replace('foo($X)', 'bar($X)');

    expect(text.split('## a.ts').length - 1).toBe(1);
    expect(text.split('## b.ts').length - 1).toBe(1);
    expect(text.split('# src/').length - 1).toBe(1);
    expect(text).toContain('## a.ts\n2:\n  - foo(2)\n  + bar(2)\n\n1:\n  - foo(1)\n  + bar(1)');
    expect(text).toContain('To apply changes, run with dryRun: false');
  });

  it('shows at most 50 changes and keeps the footer when the switch is on', async () => {
    setSwitch('1');
    const source = Array.from({ length: 52 }, (_, index) => `foo(${index});`).join('\n') + '\n';
    writeSource('src/a.ts', source);

    const text = await replace('foo($X)', 'bar($X)');

    expect(text.split('\n  - foo(').length - 1).toBe(50);
    expect(text).toContain('... and 2 more changes');
  });
});
