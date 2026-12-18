import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Shared contract for skills that are user-invoked only (disable-model-invocation).
// One entry per line, sorted by name. Each step adds only its own entries.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'design-extract', maxBytes: 3500 },
];

// `references/...` resolves from the skill directory; `scripts/...` from the plugin root.
const RELATIVE_LINK = /\b(?:references|scripts)\/[\w-]+(?:[./][\w-]+)*/g;

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(REPO_ROOT, 'skills', name);
    const source = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

    describe(name, () => {
      it('declares disable-model-invocation: true', () => {
        expect(source).toMatch(/^disable-model-invocation: true$/m);
      });

      it(`keeps SKILL.md below ${maxBytes} bytes`, () => {
        expect(Buffer.byteLength(source)).toBeLessThan(maxBytes);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        for (const [link] of source.matchAll(RELATIVE_LINK)) {
          const base = link.startsWith('scripts/') ? REPO_ROOT : skillDir;
          expect(existsSync(join(base, link)), link).toBe(true);
        }
      });
    });
  }
});
