// The Node entry points of the council worker and of the media jobs start provider CLIs and git, so on Windows each must
// harden the executable search before it runs. The hardening runs only on Windows, so this checks the source: the entry
// point imports it and calls it before its main code starts.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts');

// Each entry point with the first top-level call that starts its work.
const ENTRY_POINTS = [
  { file: join('lib', 'council', 'worker.mjs'), importPath: '../windows-search.mjs', start: 'start();' },
  { file: 'media-worker.mjs', importPath: './lib/windows-search.mjs', start: 'run().catch(' },
  { file: 'media-wake.mjs', importPath: './lib/windows-search.mjs', start: 'main().then(' },
  { file: 'vision-bridge.mjs', importPath: './lib/windows-search.mjs', start: 'main();' },
];

describe('entry point windows executable search hardening', () => {
  for (const { file, importPath, start } of ENTRY_POINTS) {
    it(`${file} imports hardenWindowsExeSearch and calls it before its work starts`, () => {
      const source = readFileSync(join(SCRIPTS, file), 'utf8');
      expect(source).toContain(`import { hardenWindowsExeSearch } from '${importPath}';`);
      const call = source.indexOf('hardenWindowsExeSearch();');
      expect(call).toBeGreaterThan(-1);
      expect(call).toBeLessThan(source.indexOf(start));
    });
  }
});
