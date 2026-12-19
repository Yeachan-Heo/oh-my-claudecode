import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  formatGroupedFiles,
  groupedOutputRoot,
  isGroupedOutputEnabled,
} from '../../tools/grouped-file-output.js';

const ROOT = resolve('grouped-root');

describe('formatGroupedFiles', () => {
  it('prints the root once, one heading per directory and per file, and groups bodies by file', () => {
    const text = formatGroupedFiles(
      [
        { file: join(ROOT, 'src', 'a.ts'), body: 'A1' },
        { file: join(ROOT, 'src', 'a.ts'), body: 'A2' },
        { file: join(ROOT, 'src', 'b.ts'), body: 'B1' },
        { file: join(ROOT, 'lib', 'c.ts'), body: 'C1' },
        { file: join(ROOT, 'src', 'a.ts'), body: 'A3' },
      ],
      { root: ROOT },
    );

    expect(text).toBe(
      [
        `Root: ${ROOT}`,
        '',
        '# src/',
        '',
        '## a.ts',
        'A1',
        '',
        'A2',
        '',
        'A3',
        '',
        '## b.ts',
        'B1',
        '',
        '# lib/',
        '',
        '## c.ts',
        'C1',
      ].join('\n'),
    );
  });

  it('keeps a file outside the root under its absolute path, without a directory heading', () => {
    const outside = resolve('elsewhere', 'x.ts');

    const text = formatGroupedFiles(
      [
        { file: join(ROOT, 'src', 'a.ts'), body: 'A1' },
        { file: outside, body: 'X1' },
      ],
      { root: ROOT },
    );

    expect(text).toBe(
      [`Root: ${ROOT}`, '', '# src/', '', '## a.ts', 'A1', '', `## ${outside}`, 'X1'].join('\n'),
    );
  });

  it('uses the dot directory heading for a file at the root', () => {
    const text = formatGroupedFiles([{ file: join(ROOT, 'README.md'), body: 'R1' }], { root: ROOT });

    expect(text).toBe([`Root: ${ROOT}`, '', '# ./', '', '## README.md', 'R1'].join('\n'));
  });

  it('prints only the root line when there are no entries', () => {
    expect(formatGroupedFiles([], { root: ROOT })).toBe(`Root: ${ROOT}`);
  });
});

describe('grouped output switch and root', () => {
  const originalSwitch = process.env.OMC_GROUPED_OUTPUT;
  const directories: string[] = [];

  afterEach(() => {
    if (originalSwitch === undefined) {
      delete process.env.OMC_GROUPED_OUTPUT;
    } else {
      process.env.OMC_GROUPED_OUTPUT = originalSwitch;
    }
    vi.restoreAllMocks();
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('is on only when OMC_GROUPED_OUTPUT is 1', () => {
    process.env.OMC_GROUPED_OUTPUT = '1';
    expect(isGroupedOutputEnabled()).toBe(true);

    process.env.OMC_GROUPED_OUTPUT = '0';
    expect(isGroupedOutputEnabled()).toBe(false);

    delete process.env.OMC_GROUPED_OUTPUT;
    expect(isGroupedOutputEnabled()).toBe(false);
  });

  it('uses the git top level of the working directory, and the working directory outside git', () => {
    const plain = mkdtempSync(join(tmpdir(), 'omc-grouped-plain-'));
    directories.push(plain);
    vi.spyOn(process, 'cwd').mockReturnValue(plain);
    expect(groupedOutputRoot()).toBe(plain);
    vi.restoreAllMocks();

    const repo = mkdtempSync(join(tmpdir(), 'omc-grouped-repo-'));
    directories.push(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const nested = join(repo, 'pkg');
    mkdirSync(nested);
    vi.spyOn(process, 'cwd').mockReturnValue(nested);
    expect(groupedOutputRoot()).toBe(repo);
  });
});
