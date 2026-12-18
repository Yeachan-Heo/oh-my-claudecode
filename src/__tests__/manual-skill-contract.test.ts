import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Skills that are invoked by hand only (disable-model-invocation: true). One entry per line, sorted by name.
 * Each entry: the SKILL.md keeps the flag, every relative references/ or scripts/ link exists, and SKILL.md stays
 * below maxBytes.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'connectors', maxBytes: 2048 },
];

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    it(`${name}: manual flag, bounded size, and existing relative links`, () => {
      const skillDir = join(SKILLS_DIR, name);
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      expect(text, `${name} disable-model-invocation`).toMatch(/^disable-model-invocation: true$/m);
      expect(Buffer.byteLength(text), `${name} SKILL.md size`).toBeLessThan(maxBytes);
      for (const match of text.matchAll(/((?:references|scripts)\/[^\s)`'"]+)/g)) {
        const link = match[1];
        expect(existsSync(join(skillDir, link)), `${name} link ${link}`).toBe(true);
      }
    });
  }
});
