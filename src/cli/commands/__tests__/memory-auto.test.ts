import { describe, expect, it } from 'vitest';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { resolveAutoMemoryScript, runAutoMemoryCommand } from '../memory-auto.js';

const SCRIPT = join('scripts', 'auto-memory.mjs');

// A file-existence check over one set of paths, standing in for the file system.
function existingOnly(...paths: string[]): (path: string) => boolean {
  const known = new Set(paths);
  return (path) => known.has(path);
}

describe('resolveAutoMemoryScript', () => {
  it('finds the script from the shipped bridge directory, two levels above the package file it was built from', () => {
    const pkg = join('/installed', 'oh-my-claudecode');
    const script = join(pkg, SCRIPT);
    expect(resolveAutoMemoryScript(join(pkg, 'bridge'), existingOnly(script))).toBe(script);
  });

  it('finds the script from the compiled and the source command directories', () => {
    const pkg = join('/checkout', 'oh-my-claudecode');
    const script = join(pkg, SCRIPT);
    expect(resolveAutoMemoryScript(join(pkg, 'dist', 'cli', 'commands'), existingOnly(script))).toBe(script);
    expect(resolveAutoMemoryScript(join(pkg, 'src', 'cli', 'commands'), existingOnly(script))).toBe(script);
  });

  it('returns null when no installation directory above holds the script', () => {
    expect(resolveAutoMemoryScript(join('/nowhere', 'bridge'), existingOnly())).toBeNull();
  });

  it('resolves the real script from this source tree', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const script = resolveAutoMemoryScript(here);
    expect(script).not.toBeNull();
    expect(existsSync(script as string)).toBe(true);
  });
});

describe('runAutoMemoryCommand', () => {
  it('refuses a rebuild with exit code 2 while OMC_AUTO_MEMORY is not 1, before it starts anything', () => {
    const saved = process.env.OMC_AUTO_MEMORY;
    delete process.env.OMC_AUTO_MEMORY;
    try {
      expect(runAutoMemoryCommand(['--rebuild'])).toBe(2);
    } finally {
      if (saved === undefined) delete process.env.OMC_AUTO_MEMORY;
      else process.env.OMC_AUTO_MEMORY = saved;
    }
  });
});
