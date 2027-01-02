import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LINES = 800;
const MODULES = [
  'features-screen/render.ts',
  'features-screen/layout.ts',
  'features-screen/bundle.ts',
  'features-screen/pages.ts',
  'commands/features.ts',
  'commands/features-bundle.ts',
  'commands/features-bundle-save.ts',
];

describe('feature module split', () => {
  it('keeps every features module at or below the 800-line limit', () => {
    for (const module of MODULES) {
      const lines = readFileSync(join(ROOT, module), 'utf8').trimEnd().split('\n').length;
      expect(lines, module).toBeLessThanOrEqual(MAX_LINES);
    }
  });
});
