import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));
const LIB = join(REPO_ROOT, 'scripts', 'lib');

describe('provider/lib modules loaded by the observation code', () => {
  it('no lib module requires provider/lib relative to its own file', () => {
    // esbuild names bridge/*.cjs as import.meta.url, so `../provider/lib/...` points to <pkg>/provider/lib there, which does not exist.
    const offenders = readdirSync(LIB)
      .filter(file => file.endsWith('.mjs'))
      .filter(file => /require\(['"]\.\.\/provider\//.test(readFileSync(join(LIB, file), 'utf8')));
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
});
