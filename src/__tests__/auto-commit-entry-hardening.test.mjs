// The turn-commit entry points start `git` (through execFileSync). On Windows they must harden the executable search like the
// other entry points (scripts/auto-memory.mjs). The hardening runs only on Windows, so this checks the source: each file imports
// it and calls it before its first child process starts.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

const ENTRY_POINTS = [
  { file: 'auto-commit.mjs', importPath: './lib/windows-search.mjs', firstStart: "await import('./lib/auto-checkpoint.mjs')" },
  { file: 'session-archive.mjs', importPath: './lib/windows-search.mjs', firstStart: 'await import(pathToFileURL(join(' },
  { file: join('lib', 'auto-commit.mjs'), importPath: './windows-search.mjs', firstStart: 'function git(' },
];

describe('turn commit entry points hardening', () => {
  for (const { file, importPath, firstStart } of ENTRY_POINTS) {
    it(`${file} imports hardenWindowsExeSearch and calls it before the first child starts`, () => {
      const source = readFileSync(join(SCRIPTS, file), 'utf8');
      expect(source).toContain(`import { hardenWindowsExeSearch } from '${importPath}';`);
      const call = source.indexOf('hardenWindowsExeSearch();');
      expect(call).toBeGreaterThan(-1);
      expect(call).toBeLessThan(source.indexOf(firstStart));
    });
  }
});
