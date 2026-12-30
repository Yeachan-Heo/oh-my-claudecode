import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DIR = fileURLToPath(new URL('..', import.meta.url));
const MAX_LINES = 800;
const MODULES = ['bundle-plan.ts', 'bundle-plan-state.ts', 'bundle-plan-assembly.ts', 'bundle-plan-planning.ts'];

describe('bundle-plan module split', () => {
  it('keeps every bundle-plan module at or below the 800-line limit', () => {
    for (const module of MODULES) {
      const lines = readFileSync(join(DIR, module), 'utf8').trimEnd().split('\n').length;
      expect(lines, module).toBeLessThanOrEqual(MAX_LINES);
    }
  });
});
