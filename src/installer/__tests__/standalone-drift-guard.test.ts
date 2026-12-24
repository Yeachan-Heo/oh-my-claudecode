import { existsSync, readFileSync } from 'node:fs';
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
