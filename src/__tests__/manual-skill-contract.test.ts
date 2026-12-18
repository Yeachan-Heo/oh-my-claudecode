import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Skills that a user starts by hand. Sorted by name, one entry per line. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'verify-pr', maxBytes: 8192 },
];

const SKILLS_DIR = join(import.meta.dirname, '../../skills');

describe('manual skill contract', () => {
  for (const skill of MANUAL_SKILLS) {
    describe(skill.name, () => {
      const dir = join(SKILLS_DIR, skill.name);
      const skillPath = join(dir, 'SKILL.md');
      const text = readFileSync(skillPath, 'utf8');

      it('is excluded from model invocation', () => {
        expect(text).toMatch(/^disable-model-invocation: true$/m);
      });

      it('links only to references and scripts that exist', () => {
        const links = [...text.matchAll(/(?:references|scripts)\/[A-Za-z0-9_./-]+/g)].map((match) => match[0]);
        for (const link of links) {
          expect(existsSync(join(dir, link)), `missing ${link}`).toBe(true);
        }
      });

      it('stays below its byte limit', () => {
        expect(statSync(skillPath).size).toBeLessThan(skill.maxBytes);
      });
    });
  }
});
