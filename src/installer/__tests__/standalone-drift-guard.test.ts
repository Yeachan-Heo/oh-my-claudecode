import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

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
