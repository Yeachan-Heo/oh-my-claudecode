/* global URL */
/**
 * Host contract of the hooks module hooks/jev-compaction.mjs. The host loads the module only when it imports plain files of
 * its plugin and every handler it registers is a function declared at the top of the file. A plugin file that the module
 * imports must hold no import statement and no Node API, because the handlers call into it.
 * The checks read the source as text, not through a parser: they catch the forms named below, not every possible form.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HOOK = join(ROOT, 'hooks', 'jev-compaction.mjs');
const read = (path) => readFileSync(path, 'utf8');
// A relative import of the module, in either quote style.
const RELATIVE_IMPORT = /^\s*import\s+(?:[^;'"]*?\bfrom\s+)?(['"])(\.[^'"]+)\1/gm;
// Any form that loads a module into a plain file: a static import, a dynamic import() or a re-export.
const MODULE_LOAD = /^\s*import\s|\bimport\s*\(|\bexport\s*(?:\*(?:\s*as\s+[\w$]+)?|\{[^}]*\})\s*from\b/m;
// Any Node API: a node: specifier in any quote style, require, the Buffer global, or a property of process.
const NODE_API = /['"`]node:|\brequire\b|\bBuffer\b|\bprocess\./;
// A handler registration whose callback is a named function, optionally after an options object.
const REGISTRATION = /\bon\(\s*'[^']+'\s*,\s*(?:\{[^}]*\}\s*,\s*)?([A-Za-z_$][\w$]*)\s*\)/g;

describe('jev-compaction hooks module: host contract', () => {
  it('the module imports only relative plugin files, and each one holds no import and no Node API', () => {
    const source = read(HOOK);
    const statements = source.match(/^\s*import\b/gm) ?? [];
    const specs = [...source.matchAll(RELATIVE_IMPORT)].map((m) => m[2]);
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.length, 'an import statement of the module names no relative plugin file').toBe(statements.length);
    for (const spec of specs) {
      const text = read(resolve(dirname(HOOK), spec));
      expect(text, `${spec} has an import or a re-export`).not.toMatch(MODULE_LOAD);
      expect(text, `${spec} uses a Node API`).not.toMatch(NODE_API);
    }
  });

  it('every handler the module registers is a function declared at the top level of the file', () => {
    const source = read(HOOK);
    const calls = source.match(/\bon\(/g) ?? [];
    const registrations = [...source.matchAll(REGISTRATION)];
    expect(calls.length).toBeGreaterThan(3);
    expect(registrations.length, 'an on() call passes something other than a named function').toBe(calls.length);
    for (const [, name] of registrations) {
      expect(source, `${name} is not declared in the module`).toMatch(new RegExp(`^(?:async )?function\\*? ?${name}\\(`, 'm'));
    }
  });
});
