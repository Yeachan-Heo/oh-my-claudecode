import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { astGrepReplaceTool } from '../../tools/ast-tools.js';

const fsControl = vi.hoisted(() => ({
  writeFailure: undefined as undefined | ((target: string) => NodeJS.ErrnoException | undefined),
}));

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const failure = fsControl.writeFailure?.(String(args[0]));
      if (failure) throw failure;
      return actual.writeFileSync(...args);
    },
  };
});

function accessDenied(target: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
}

describe('ast_grep_replace write failures', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ast-replace-write-'));
  });

  afterEach(() => {
    fsControl.writeFailure = undefined;
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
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

  it('reports the file that failed to write and counts only the file that was written', async () => {
    const failing = join(dir, 'a.ts');
    const written = join(dir, 'b.ts');
    writeFileSync(failing, 'foo(1)\n');
    writeFileSync(written, 'foo(2)\n');
    fsControl.writeFailure = target => (target.endsWith('a.ts') ? accessDenied(target) : undefined);

    const text = await replace(dir);

    expect(text).toContain(`Failed to write ${failing}: EACCES`);
    expect(text).toContain('Found 1 replacement(s) in 2 file(s)');
    expect(text).not.toContain(`${failing}:1`);
    expect(readFileSync(failing, 'utf-8')).toBe('foo(1)\n');
    expect(readFileSync(written, 'utf-8')).toBe('bar(2)\n');
  });

  it.skipIf(process.getuid?.() === 0)(
    'reports a read-only file in a read-only directory without changing it',
    async () => {
      const file = join(dir, 'ro.ts');
      writeFileSync(file, 'foo(1)\n');
      chmodSync(file, 0o444);
      chmodSync(dir, 0o555);

      const text = await replace(dir);

      expect(text).toContain(`Failed to write ${file}: `);
      expect(text).toContain('Found 0 replacement(s) in 1 file(s)');
      expect(readFileSync(file, 'utf-8')).toBe('foo(1)\n');
    },
  );
});
