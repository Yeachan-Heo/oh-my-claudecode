import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
// A relative `references/` or `scripts/` path written as a markdown link target or a code span.
const RELATIVE_LINK = /(?:\]\(|`)(?:\.\/)?((?:references|scripts)\/[^)`#\s]+)/g;

/** Skills that only run when the user types their slash command. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'semantic-grep-install', maxBytes: 5000 },
];

describe('manual-only skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillPath = join(skillDir, 'SKILL.md');

      it('declares disable-model-invocation: true', () => {
        expect(readFileSync(skillPath, 'utf-8')).toMatch(/^disable-model-invocation: true$/m);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const text = readFileSync(skillPath, 'utf-8');
        for (const match of text.matchAll(RELATIVE_LINK)) {
          const target = resolve(skillDir, match[1]);
          expect(existsSync(target), `${name} links to missing ${match[1]}`).toBe(true);
        }
      });

      it(`keeps SKILL.md below ${maxBytes} bytes`, () => {
        expect(statSync(skillPath).size).toBeLessThan(maxBytes);
      });
    });
  }
});
