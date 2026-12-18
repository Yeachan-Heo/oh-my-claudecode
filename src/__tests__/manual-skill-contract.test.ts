import { describe, expect, it } from 'vitest';
import { readFileSync, statSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * Skills that load only when invoked by hand (`disable-model-invocation: true`). One entry per line, sorted by name.
 * `maxBytes` is the budget for the SKILL.md file.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'stuck', maxBytes: 4000 },
];

const SKILLS_DIR = join(__dirname, '..', '..', 'skills');

describe('manual skill contract', () => {
  it('lists its skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillFile = join(SKILLS_DIR, name, 'SKILL.md');
      const text = readFileSync(skillFile, 'utf8');

      it('is invoked by hand only', () => {
        expect(text).toMatch(/^disable-model-invocation: true$/m);
      });

      it('links only to references and scripts that exist', () => {
        const links = [...text.matchAll(/\]\(((?:references|scripts)\/[^)#\s]+)/g)].map((match) => match[1]);
        for (const link of links) {
          expect(existsSync(join(SKILLS_DIR, name, link)), link).toBe(true);
        }
      });

      it('stays below its byte budget', () => {
        expect(statSync(skillFile).size).toBeLessThan(maxBytes);
      });
    });
  }
});
