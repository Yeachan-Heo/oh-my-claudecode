import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(join(import.meta.dirname, '../..'));

// One entry per manual-only skill. Sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'api-design', maxBytes: 4000 },
  { name: 'string-review', maxBytes: 4000 },
];

// Markdown link targets that point into a skill's own references/ or scripts/.
const LOCAL_LINK = /\]\(((?:\.\/)?(?:references|scripts)\/[^)\s#]+)\)/g;

describe('manual-only skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(REPO_ROOT, 'skills', name);
    const skillFile = join(skillDir, 'SKILL.md');

    it(`${name} is manual-only`, () => {
      expect(readFileSync(skillFile, 'utf8')).toContain('disable-model-invocation: true');
    });

    it(`${name} resolves every relative references/ and scripts/ link`, () => {
      const source = readFileSync(skillFile, 'utf8');
      for (const match of source.matchAll(LOCAL_LINK)) {
        const target = resolve(skillDir, match[1]);
        expect(existsSync(target), `${name}: broken link ${match[1]}`).toBe(true);
      }
    });

    it(`${name} SKILL.md stays below ${maxBytes} bytes`, () => {
      expect(statSync(skillFile).size).toBeLessThan(maxBytes);
    });
  }
});
