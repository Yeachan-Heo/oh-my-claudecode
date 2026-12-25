import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { astGrepReplaceTool } from '../../tools/ast-tools.js';

// Each test works in its own temporary git repo.
describe('ast_grep_replace safety', () => {
  let base: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-ast-replace-')));
    execFileSync('git', ['init', '-q', base]);
    mkdirSync(join(base, 'src'));
    process.chdir(base);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  // Git with a fixed identity, and local clones allowed for the submodule test.
  const git = (cwd: string, ...args: string[]): void => {
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', ...args],
      { cwd, stdio: 'ignore' },
    );
  };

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

  it('a file ignored by git is not rewritten by a repo-wide replace', async () => {
    writeFileSync(join(base, '.gitignore'), 'src/ignored.ts\n');
    writeFileSync(join(base, 'src', 'tracked.ts'), 'foo(1);\n');
    writeFileSync(join(base, 'src', 'ignored.ts'), 'foo(2);\n');

    const text = await replace('src');

    // Sanity: the tool does rewrite the tracked file, so the ignored one is not left unchanged by accident.
    expect(readFileSync(join(base, 'src', 'tracked.ts'), 'utf-8')).toContain('bar(1)');
    expect(readFileSync(join(base, 'src', 'ignored.ts'), 'utf-8')).toBe('foo(2);\n');
    expect(text).toContain(`Skipped ${join(base, 'src', 'ignored.ts')}: ignored by git`);
    expect(text).toContain('Found 1 replacement(s) in 1 file(s)');
  });

  it('a file ignored by git is rewritten when it is named as the path', async () => {
    writeFileSync(join(base, '.gitignore'), 'src/ignored.ts\n');
    writeFileSync(join(base, 'src', 'ignored.ts'), 'foo(2);\n');

    await replace('src/ignored.ts');

    expect(readFileSync(join(base, 'src', 'ignored.ts'), 'utf-8')).toContain('bar(2)');
  });

  it('a file ignored by git is not rewritten when a submodule sits below the searched directory', async () => {
    const source = realpathSync(mkdtempSync(join(tmpdir(), 'omc-ast-sub-src-')));
    try {
      git(source, 'init', '-q');
      writeFileSync(join(source, 'lib.ts'), 'foo(3);\n');
      git(source, 'add', 'lib.ts');
      git(source, 'commit', '-q', '-m', 'init');
      git(base, 'commit', '--allow-empty', '-q', '-m', 'init');
      git(base, 'submodule', 'add', '-q', source, 'src/sub');
      writeFileSync(join(base, '.gitignore'), 'src/ignored.ts\n');
      writeFileSync(join(base, 'src', 'tracked.ts'), 'foo(1);\n');
      writeFileSync(join(base, 'src', 'ignored.ts'), 'foo(2);\n');

      await replace('src');

      expect(readFileSync(join(base, 'src', 'tracked.ts'), 'utf-8')).toContain('bar(1)');
      expect(readFileSync(join(base, 'src', 'ignored.ts'), 'utf-8')).toBe('foo(2);\n');
      expect(readFileSync(join(base, 'src', 'sub', 'lib.ts'), 'utf-8')).toBe('foo(3);\n');
    } finally {
      rmSync(source, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('a submodule named as the path is rewritten', async () => {
    const source = realpathSync(mkdtempSync(join(tmpdir(), 'omc-ast-sub-named-')));
    try {
      git(source, 'init', '-q');
      writeFileSync(join(source, 'lib.ts'), 'foo(3);\n');
      git(source, 'add', 'lib.ts');
      git(source, 'commit', '-q', '-m', 'init');
      git(base, 'commit', '--allow-empty', '-q', '-m', 'init');
      git(base, 'submodule', 'add', '-q', source, 'src/sub');

      await replace('src/sub');

      expect(readFileSync(join(base, 'src', 'sub', 'lib.ts'), 'utf-8')).toContain('bar(3)');
    } finally {
      rmSync(source, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it('a nested checkout below the searched directory is not rewritten', async () => {
    mkdirSync(join(base, 'src', 'nested'));
    git(join(base, 'src', 'nested'), 'init', '-q');
    writeFileSync(join(base, 'src', 'nested', 'inner.ts'), 'foo(4);\n');
    writeFileSync(join(base, 'src', 'tracked.ts'), 'foo(1);\n');

    const text = await replace('src');

    expect(readFileSync(join(base, 'src', 'tracked.ts'), 'utf-8')).toContain('bar(1)');
    expect(readFileSync(join(base, 'src', 'nested', 'inner.ts'), 'utf-8')).toBe('foo(4);\n');
    expect(text).toContain(`Skipped ${join(base, 'src', 'nested', 'inner.ts')}: inside a nested checkout`);
    expect(text).toContain('Found 1 replacement(s) in 1 file(s)');
  });

  it('a non-UTF-8 file without a match is not reported', async () => {
    writeFileSync(
      join(base, 'src', 'latin.ts'),
      Buffer.concat([Buffer.from('const label = "caf'), Buffer.from([0xe9]), Buffer.from('";\n')]),
    );

    const text = await replace('src');

    expect(text).toContain('No matches found');
    expect(text).not.toContain('Failed to write');
  });

  it('a latin-1 file is not rewritten as UTF-8 with its non-ASCII byte lost', async () => {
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
