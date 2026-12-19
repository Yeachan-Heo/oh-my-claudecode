/* global URL */
/**
 * Host contract of the hooks module hooks/jev-compaction.mjs. The host loads the module only when it imports plain files of
 * its plugin and every handler it registers is a function declared at the top of the file. A plugin file that the module
 * imports must hold no import statement and no Node API, because the handlers call into it.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'jev-compaction.mjs');
const read = (path) => readFileSync(path, 'utf8');

describe('jev-compaction hooks module: host contract', () => {
  it('every plugin file the module imports holds no import statement and no Node API', () => {
    const source = read(HOOK);
    const imports = [...source.matchAll(/^\s*import\s[^;]*?from\s+'(\.[^']+)'/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      const text = read(resolve(dirname(HOOK), spec));
      expect(text, `${spec} has an import statement`).not.toMatch(/^\s*import\s/m);
      expect(text, `${spec} uses a Node API`).not.toMatch(/from\s+'node:|\brequire\(|\bprocess\.(?:env|argv|cwd|exit|platform)\b/);
    }
  });

  it('every handler the module registers is a function declared at the top level of the file', () => {
    const source = read(HOOK);
    const handlers = [...source.matchAll(/\bon\(\s*'[^']+'\s*,\s*(?:\{[^}]*\}\s*,\s*)?([A-Za-z_$][\w$]*)\s*\)/g)].map((m) => m[1]);
    expect(handlers.length).toBeGreaterThan(3);
    for (const name of handlers) {
      expect(source, `${name} is not declared in the module`).toMatch(new RegExp(`^(?:async )?function\\*? ?${name}\\(`, 'm'));
    }
  });
});
