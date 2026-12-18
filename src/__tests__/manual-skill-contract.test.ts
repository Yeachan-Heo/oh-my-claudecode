import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

/**
 * Manual skills are invoked by the owner only (`disable-model-invocation: true`), so their description
 * stays out of the model context. One entry per skill, sorted by name. `maxBytes` bounds SKILL.md.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'manager', maxBytes: 8192 },
];

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const dir = join(SKILLS_DIR, name);
      const skillPath = join(dir, 'SKILL.md');
      const text = readFileSync(skillPath, 'utf8');

      it('is invoked by the owner only', () => {
        const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? '';
        expect(frontmatter).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('has every relative references and scripts link present', () => {
        const links = [...text.matchAll(/(?:references|scripts)\/[\w\-/]+(?:\.\w+)?/g)].map((match) => match[0]);
        expect(links.length).toBeGreaterThan(0);
        for (const link of links) {
          expect(existsSync(join(dir, link)), link).toBe(true);
        }
      });

      it(`keeps SKILL.md under ${maxBytes} bytes`, () => {
        expect(statSync(skillPath).size).toBeLessThan(maxBytes);
      });
    });
  }
});
