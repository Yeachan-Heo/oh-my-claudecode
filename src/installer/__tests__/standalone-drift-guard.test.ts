import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { describe, expect, it } from 'vitest';

// Every scripts/lib file a standalone hook loads, through a relative static, dynamic or require import, must be in
// STANDALONE_HOOK_LIB_FILES: the installer copies only that list, so a missing file fails at load with ERR_MODULE_NOT_FOUND.
describe('standalone hook lib closure', () => {
  it('lists every scripts/lib file reachable from the standalone hook templates', () => {
    const root = process.cwd();
    const installer = readFileSync(join(root, 'src', 'installer', 'index.ts'), 'utf8');
    const list = new Set([...(installer.match(/export const STANDALONE_HOOK_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]));
    expect(list.size).toBeGreaterThan(0);
    // state-lock.mjs, escalation-start.mjs and openclaw-wake.mjs are written by the installer itself (openclaw-wake as a bridge to the
    // package copy), not copied from scripts/lib.
    const generated = new Set(['state-lock.mjs', 'escalation-start.mjs', 'openclaw-wake.mjs']);
    const sourceOf = (installed: string): string | undefined => {
      if (installed.startsWith('hooks/lib/')) {
        const rel = installed.slice('hooks/lib/'.length);
        if (existsSync(join(root, 'scripts', 'lib', rel))) return join('scripts', 'lib', rel);
        if (existsSync(join(root, 'templates', 'hooks', 'lib', rel))) return join('templates', 'hooks', 'lib', rel);
        return undefined;
      }
      const rel = installed.slice('hooks/'.length);
      return existsSync(join(root, 'templates', 'hooks', rel)) ? join('templates', 'hooks', rel) : undefined;
    };
    const queue = [
      ...readdirSync(join(root, 'templates', 'hooks')).filter((f) => f.endsWith('.mjs')).map((f) => `hooks/${f}`),
      ...[...list].map((f) => `hooks/lib/${f}`),
    ];
    const seen = new Set<string>();
    const missing = new Set<string>();
    while (queue.length > 0) {
      const installed = queue.pop() as string;
      if (seen.has(installed)) continue;
      seen.add(installed);
      const source = sourceOf(installed);
      if (source === undefined) {
        missing.add(installed);
        continue;
      }
      const rel = installed.startsWith('hooks/lib/') ? installed.slice('hooks/lib/'.length) : undefined;
      if (rel !== undefined && !list.has(rel) && !generated.has(rel) && source.startsWith(join('scripts', 'lib'))) missing.add(installed);
      if (!/\.(mjs|cjs|js)$/.test(source)) continue;
      const text = readFileSync(join(root, source), 'utf8');
      const specs = [...text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+)\1/g)].map((m) => m[2]);
      for (const m of text.matchAll(/join\(\s*__dirname((?:\s*,\s*'[^']+')+)\s*\)/g)) {
        const spec = `./${[...m[1].matchAll(/'([^']+)'/g)].map((p) => p[1]).join('/')}`;
        if (/\.(mjs|cjs|js)$/.test(spec)) specs.push(spec);
      }
      for (const spec of specs) {
        const target = posix.normalize(posix.join(posix.dirname(installed), spec));
        if (target.startsWith('hooks/')) queue.push(target);
      }
    }
    expect([...missing].sort()).toEqual([]);
  });
});

// The Stop drift guard is plugin-only. A standalone install never runs it, so it ships no template copy and no plan-turn
// library: the standalone set has no state writer for the guard, and the docs say a standalone install never blocks.
describe('standalone install and the drift guard', () => {
  it('has no standalone template copy of the drift guard', () => {
    expect(existsSync(join(process.cwd(), 'templates', 'hooks', 'workflow-drift-guard.mjs'))).toBe(false);
  });

  it('does not install the plan-turn guard library into hooks/lib', () => {
    const installer = readFileSync(join(process.cwd(), 'src', 'installer', 'index.ts'), 'utf8');
    const libList = installer.match(/const STANDALONE_HOOK_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1];
    expect(libList).toBeDefined();
    expect(libList).toContain("'atomic-write.mjs'");
    expect(libList).not.toContain("'plan-turn-guard.mjs'");
  });
});

describe('standalone skill helpers cover the imports of skill scripts', () => {
  const libDir = join(process.cwd(), 'scripts', 'lib');

  function importSpecifiers(text: string): string[] {
    const specifiers: string[] = [];
    const pattern = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) specifiers.push(match[1]);
    return specifiers;
  }

  // Skill scripts live at `skills/<skill>/<file>.mjs` or `skills/<skill>/scripts/<file>.mjs`. A standalone install copies the
  // skill to `<config>/skills/<skill>/`, so their `../` steps reach `<config>/scripts/lib/` only for provisioned helpers.
  function skillScriptPaths(): string[] {
    const skillsDir = join(process.cwd(), 'skills');
    const paths: string[] = [];
    for (const skill of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!skill.isDirectory()) continue;
      const dir = join(skillsDir, skill.name);
      for (const file of readdirSync(dir)) {
        if (file.endsWith('.mjs')) paths.push(join(dir, file));
      }
      const scriptsDir = join(dir, 'scripts');
      if (existsSync(scriptsDir)) {
        for (const file of readdirSync(scriptsDir)) {
          if (file.endsWith('.mjs')) paths.push(join(scriptsDir, file));
        }
      }
    }
    return paths;
  }

  it('provisions every scripts/lib helper that a skill script reaches through its imports', () => {
    const installer = readFileSync(join(process.cwd(), 'src', 'installer', 'index.ts'), 'utf8');
    const list = installer.match(/const STANDALONE_SKILL_SCRIPT_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1];
    expect(list).toBeDefined();
    const provisioned = (list ?? '').match(/'[^']+'/g)?.map((quoted) => quoted.slice(1, -1)) ?? [];
    expect(provisioned.length).toBeGreaterThan(0);
    for (const name of provisioned) expect(existsSync(join(libDir, name)), name).toBe(true);

    // A helper that imports another helper is part of the closure too: the copied script fails on the missing one.
    const reached = new Set<string>();
    const visit = (name: string): void => {
      if (reached.has(name)) return;
      reached.add(name);
      for (const specifier of importSpecifiers(readFileSync(join(libDir, name), 'utf8'))) {
        const helper = /^\.\/([\w.-]+\.(?:mjs|cjs))$/.exec(specifier);
        if (helper !== null) visit(helper[1]);
      }
    };
    let entryPoints = 0;
    for (const script of skillScriptPaths()) {
      for (const specifier of importSpecifiers(readFileSync(script, 'utf8'))) {
        const helper = /^(?:\.\.\/)+scripts\/lib\/([\w.-]+\.(?:mjs|cjs))$/.exec(specifier);
        if (helper === null) continue;
        entryPoints += 1;
        visit(helper[1]);
      }
    }
    expect(entryPoints).toBeGreaterThan(0);
    expect([...reached].filter((name) => !provisioned.includes(name)).sort()).toEqual([]);
  });
});
