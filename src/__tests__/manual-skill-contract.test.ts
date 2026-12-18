import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');

/** Skills that act outside the session (push, PR, notifications) and so are never invoked by the model. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'instructions-promote', maxBytes: 3072 },
];

describe('manual skill contract', () => {
  it('lists the manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillPath = join(SKILLS_DIR, name, 'SKILL.md');
      const skillDir = join(SKILLS_DIR, name);

      it('is excluded from model invocation', () => {
        expect(readFileSync(skillPath, 'utf8')).toMatch(/^disable-model-invocation: true$/m);
      });

      it('stays under its byte budget', () => {
        expect(statSync(skillPath).size).toBeLessThan(maxBytes);
      });

      it('has every relative references/ and scripts/ link on disk', () => {
        const text = readFileSync(skillPath, 'utf8');
        const links = [...text.matchAll(/(?:^|[\s(`"'])((?:references|scripts)\/[A-Za-z0-9._\/-]+)/g)].map((m) => m[1]);
        for (const link of links) {
          expect(existsSync(join(skillDir, link)), link).toBe(true);
        }
      });
    });
  }
});
