import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

// Skills the user starts by slash command only (disable-model-invocation: true).
// One entry per line, sorted by name. maxBytes caps the SKILL.md size.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'co-change', maxBytes: 6000 },
];

// A relative link is a `references/...` or `scripts/...` path that is not part of a longer path.
const RELATIVE_LINK = /(?<![\w./-])((?:references|scripts)\/[\w./-]*[\w])/g;

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(REPO_ROOT, 'skills', name);
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

    it(`${name}: is marked disable-model-invocation: true`, () => {
      expect(text).toMatch(/^disable-model-invocation: true$/m);
    });

    it(`${name}: every relative references/ and scripts/ link exists`, () => {
      for (const match of text.matchAll(RELATIVE_LINK)) {
        const link = match[1];
        expect(existsSync(join(skillDir, link)), `${name} links to missing ${link}`).toBe(true);
      }
    });

    it(`${name}: SKILL.md stays below ${maxBytes} bytes`, () => {
      expect(Buffer.byteLength(text, 'utf-8')).toBeLessThan(maxBytes);
    });
  }
});
