import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Skills that run only when the user invokes them (`disable-model-invocation: true`). Sorted by name. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'repo-recap', maxBytes: 9500 },
];

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(REPO_ROOT, 'skills', name);
      const skillPath = join(skillDir, 'SKILL.md');

      it('is manual-only', () => {
        expect(existsSync(skillPath), `${name} SKILL.md exists`).toBe(true);
        const content = readFileSync(skillPath, 'utf-8');
        expect(content).toMatch(/^disable-model-invocation: true$/m);
      });

      it(`keeps SKILL.md below ${maxBytes} bytes`, () => {
        expect(readFileSync(skillPath).length).toBeLessThan(maxBytes);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const content = readFileSync(skillPath, 'utf-8');
        const links = [...content.matchAll(/(?:references|scripts)\/[A-Za-z0-9._/-]+/g)].map((match) => match[0]);
        for (const link of links) {
          expect(existsSync(join(skillDir, link)), `${name} link ${link}`).toBe(true);
        }
      });
    });
  }
});
