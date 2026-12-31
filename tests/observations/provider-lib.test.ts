import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const LIB = join(REPO_ROOT, 'scripts', 'lib');

describe('provider/lib modules loaded by the observation code', () => {
  it('no lib module requires provider/lib relative to its own file', () => {
    // esbuild names bridge/*.cjs as import.meta.url, so `../provider/lib/...` points to <pkg>/provider/lib there, which does not exist.
    // The rule binds only modules that some bridge/*.cjs bundle reaches. read-budget-preflight.mjs does not: its only importers are
    // scripts/pre-tool-enforcer.mjs and scripts/lib/read-dedup.mjs, hook scripts run from the source tree, and no src/ module imports
    // either of them (git grep), so no bundle entry of scripts/build-*.mjs reaches it. Its require resolves from scripts/lib/ at
    // runtime, so it is excluded here on purpose. A src/ import of it would make this exclusion wrong.
    const NOT_BUNDLED = new Set(['read-budget-preflight.mjs']);
    const offenders = readdirSync(LIB)
      .filter(file => file.endsWith('.mjs') && !NOT_BUNDLED.has(file))
      .filter(file => /require\(['"]\.\.\/provider\//.test(readFileSync(join(LIB, file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('no module under src requires a file relative to its own import.meta.url', () => {
    // esbuild rewrites import.meta.url to the bundle file, so a relative require from src names the wrong folder in bridge/cli.cjs.
    const offenders = (readdirSync(join(REPO_ROOT, 'src'), { recursive: true }) as string[])
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.includes('__tests__'))
      .filter((file) => /createRequire\(import\.meta\.url\)\(\s*['"]\.\.?\//.test(readFileSync(join(REPO_ROOT, 'src', file), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('finds the package root from a bundle directory (bridge/) and from scripts/lib/', async () => {
    const { packageRootOf } = await import('../../scripts/lib/provider-lib.mjs');
    expect(packageRootOf(join(REPO_ROOT, 'bridge'))).toBe(REPO_ROOT);
    expect(packageRootOf(LIB)).toBe(REPO_ROOT);
  });

  it('loads redact.cjs and claude-child.cjs from scripts/provider/lib', async () => {
    const { providerLib } = await import('../../scripts/lib/provider-lib.mjs');
    expect(typeof providerLib('redact.cjs').mask).toBe('function');
    expect(typeof providerLib('claude-child.cjs').runClaudeChild).toBe('function');
  });

  it('loading observation-store needs no provider/lib, and storing fails closed without it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-provider-missing-'));
    try {
      const lib = join(root, 'scripts', 'lib');
      mkdirSync(lib, { recursive: true });
      // The copies are the import closure of observation-store.mjs; jev-mask.mjs is a scripts/lib helper without imports.
      for (const file of ['observation-store.mjs', 'jev-mask.mjs', 'private-tags.mjs', 'provider-lib.mjs']) {
        copyFileSync(join(LIB, file), join(lib, file));
      }
      const store = await import(pathToFileURL(join(lib, 'observation-store.mjs')).href);
      expect(() => store.sanitizeText('key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA')).toThrow(/scripts\/provider\/lib not found/);
      const run = vi.fn(() => ({ lastInsertRowid: 1 }));
      const db = { prepare: vi.fn(() => ({ run })) };
      expect(() => store.insertObservation(db, 's1', 1, { type: 'note', title: 'key sk-ant-api03-AAAAAAAAAAAAAAAAAAAA' })).toThrow();
      expect(() => store.insertSummary(db, 's1', 1, { investigated: 'secret', learned: '', completed: '', notes: '' })).toThrow();
      expect(run).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
