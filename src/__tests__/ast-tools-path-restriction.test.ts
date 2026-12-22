import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { astGrepReplaceTool, validateToolPath } from '../tools/ast-tools.js';
import { clearSecurityConfigCache } from '../lib/security-config.js';

describe('validateToolPath', () => {
  const originalSecurity = process.env.OMC_SECURITY;

  afterEach(() => {
    if (originalSecurity === undefined) {
      delete process.env.OMC_SECURITY;
    } else {
      process.env.OMC_SECURITY = originalSecurity;
    }
    clearSecurityConfigCache();
    vi.restoreAllMocks();
  });

  describe('when OMC_SECURITY is not set (default)', () => {
    beforeEach(() => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    });

    it('allows any path without restriction', () => {
      const result = validateToolPath('/etc/passwd');
      expect(result).toBe(resolve('/etc/passwd'));
    });

    it('allows relative paths', () => {
      const result = validateToolPath('.');
      expect(result).toBe(resolve('.'));
    });
  });

  describe('when OMC_SECURITY=strict', () => {
    beforeEach(() => {
      process.env.OMC_SECURITY = 'strict';
      clearSecurityConfigCache();
    });

    it('allows paths within project root', () => {
      const result = validateToolPath('.');
      expect(result).toBe(resolve('.'));
    });

    it('allows subdirectory paths', () => {
      const result = validateToolPath('src');
      expect(result).toBe(resolve('src'));
    });

    it('rejects absolute paths outside project root', () => {
      expect(() => validateToolPath('/etc/passwd')).toThrow('Path restricted');
    });

    it('rejects paths that traverse above project root', () => {
      expect(() => validateToolPath('../../.ssh/id_rsa')).toThrow('Path restricted');
    });

    it('rejects home directory paths', () => {
      expect(() => validateToolPath('/Users/someone/.ssh')).toThrow('Path restricted');
    });

    it('includes helpful message in error', () => {
      expect(() => validateToolPath('/etc')).toThrow('OMC_SECURITY');
    });
  });
});

describe('validateToolPath and symlinks under OMC_SECURITY=strict', () => {
  const originalSecurity = process.env.OMC_SECURITY;
  const originalCwd = process.cwd();
  let base: string;
  let repo: string;
  let outFile: string;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ast-path-symlink-'));
    repo = join(base, 'repo');
    outFile = join(base, 'out', 'x.ts');
    mkdirSync(join(base, 'out'));
    mkdirSync(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q', repo]);
    writeFileSync(outFile, 'foo(1)\n');
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    process.chdir(repo);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalSecurity === undefined) {
      delete process.env.OMC_SECURITY;
    } else {
      process.env.OMC_SECURITY = originalSecurity;
    }
    clearSecurityConfigCache();
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const replaceFoo = async (path: string): Promise<string> => {
    const result = await astGrepReplaceTool.handler({
      pattern: 'foo($A)',
      replacement: 'bar($A)',
      language: 'typescript',
      path,
      dryRun: false,
    });
    return result.content[0]?.text ?? '';
  };

  it('rejects a file symlink whose target is outside the project root', () => {
    symlinkSync('../out/x.ts', join(repo, 'link.ts'));
    expect(() => validateToolPath('link.ts')).toThrow('Path restricted');
  });

  it('ast_grep_replace does not write through a file symlink outside the root', async () => {
    symlinkSync('../out/x.ts', join(repo, 'link.ts'));
    const text = await replaceFoo('link.ts');
    expect(text).toContain('Path restricted');
    expect(readFileSync(outFile, 'utf-8')).toBe('foo(1)\n');
  });

  it('ast_grep_replace does not write through a symlink inside a subdirectory', async () => {
    symlinkSync('../../out/x.ts', join(repo, 'src', 'l.ts'));
    const text = await replaceFoo('src/l.ts');
    expect(text).toContain('Path restricted');
    expect(readFileSync(outFile, 'utf-8')).toBe('foo(1)\n');
  });

  it('ast_grep_replace does not write through a directory symlink outside the root', async () => {
    symlinkSync('../out', join(repo, 'linkdir'));
    const text = await replaceFoo('linkdir');
    expect(text).toContain('Path restricted');
    expect(readFileSync(outFile, 'utf-8')).toBe('foo(1)\n');
  });

  it('ast_grep_replace on a directory skips symlinked files and leaves their targets unchanged', async () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'foo(2)\n');
    symlinkSync('../../out/x.ts', join(repo, 'src', 'l.ts'));
    const text = await replaceFoo('src');
    expect(text).not.toContain('l.ts');
    expect(readFileSync(join(repo, 'src', 'a.ts'), 'utf-8')).toBe('bar(2)\n');
    expect(readFileSync(outFile, 'utf-8')).toBe('foo(1)\n');
  });

  it('allows a symlink whose target stays inside the project root', () => {
    writeFileSync(join(repo, 'target.ts'), 'foo(3)\n');
    symlinkSync('target.ts', join(repo, 'inner.ts'));
    expect(validateToolPath('inner.ts')).toBe(resolve('inner.ts'));
  });

  it('rejects a dangling symlink that points outside the project root', () => {
    symlinkSync('../out/brak.ts', join(repo, 'dead.ts'));
    expect(() => validateToolPath('dead.ts')).toThrow('Path restricted');
  });

  it('allows a path that does not exist yet inside the project root', () => {
    expect(validateToolPath('new/dir/file.ts')).toBe(resolve('new/dir/file.ts'));
  });
});
