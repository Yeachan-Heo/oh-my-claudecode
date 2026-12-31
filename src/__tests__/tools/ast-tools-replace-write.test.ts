import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { astGrepReplaceTool } from '../../tools/ast-tools.js';

const writeControl = vi.hoisted(() => ({
  writeFailure: undefined as undefined | ((target: string) => NodeJS.ErrnoException | undefined),
  // Refuse renames of temporary files, as Windows does for a file another process holds open.
  renameBusy: false,
}));

vi.mock('../../lib/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicReplaceUserFileSync: (...args: Parameters<typeof actual.atomicReplaceUserFileSync>) => {
      const failure = writeControl.writeFailure?.(String(args[0]));
      if (failure) throw failure;
      return actual.atomicReplaceUserFileSync(...args);
    },
  };
});

vi.mock('fs', async importOriginal => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (writeControl.renameBusy && String(args[0]).includes('.tmp.')) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${String(args[0])}'`), { code: 'EBUSY' });
      }
      return actual.renameSync(...args);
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
    writeControl.writeFailure = undefined;
    writeControl.renameBusy = false;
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

  const withPlatform = async <T>(platform: string, run: () => Promise<T>): Promise<T> => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { configurable: true, value: platform });
    try {
      return await run();
    } finally {
      Object.defineProperty(process, 'platform', { configurable: true, value: originalPlatform });
    }
  };

  it('reports the file that failed to write and counts only the file that was written', async () => {
    const failing = join(dir, 'a.ts');
    const written = join(dir, 'b.ts');
    writeFileSync(failing, 'foo(1)\n');
    writeFileSync(written, 'foo(2)\n');
    writeControl.writeFailure = target => (target.endsWith('a.ts') ? accessDenied(target) : undefined);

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

  it('keeps the mode of the replaced file', async () => {
    const file = join(dir, 'exec.ts');
    writeFileSync(file, 'foo(1)\n');
    chmodSync(file, 0o755);

    await replace(file);

    expect(readFileSync(file, 'utf-8')).toBe('bar(1)\n');
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });

  it('reports a file with other hard links as failed and does not count its replacements', async () => {
    const file = join(dir, 'a.ts');
    const other = join(dir, 'b.ts');
    writeFileSync(file, 'foo(1)\n');
    linkSync(file, other);

    const text = await replace(file);

    expect(text).toContain(`Failed to write ${file}: target has 2 hard links`);
    expect(text).toContain('Found 0 replacement(s) in 1 file(s)');
    expect(readFileSync(file, 'utf-8')).toBe('foo(1)\n');
    expect(readFileSync(other, 'utf-8')).toBe('foo(1)\n');
  });

  it('lists a file written in place when Windows refuses the rename', async () => {
    const file = join(dir, 'w.ts');
    writeFileSync(file, 'foo(1)\n');
    writeControl.renameBusy = true;

    const text = await withPlatform('win32', () => replace(file));

    expect(text).toContain(`Written in place (rename refused): ${file}`);
    expect(readFileSync(file, 'utf-8')).toBe('bar(1)\n');
  });

  it('names at most 20 skipped files and counts the rest by reason', async () => {
    execFileSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, '.gitignore'), 'ignored/\n');
    mkdirSync(join(dir, 'ignored'));
    for (let i = 0; i < 25; i += 1) writeFileSync(join(dir, 'ignored', `f${i}.ts`), 'foo(2)\n');
    writeFileSync(join(dir, 'tracked.ts'), 'foo(1)\n');

    const text = await replace(dir);

    expect(text.split('\n').filter(line => line.startsWith('Skipped '))).toHaveLength(20);
    expect(text).toContain('... and 5 more skipped files: 5 ignored by git');
    expect(text).toContain('Found 1 replacement(s) in 1 file(s)');
  });
});
