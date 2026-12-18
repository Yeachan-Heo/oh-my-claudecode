/**
 * Contract for bundled skills that run only when the user invokes them by name. Each one has
 * `disable-model-invocation: true`, every relative `references/` and `scripts/` link resolves inside the skill directory,
 * and its SKILL.md stays under its byte limit. The list is sorted by name; each feature step adds its own entries.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'contribute-fix', maxBytes: 6000 },
  { name: 'tracker-triage', maxBytes: 4096 },
];

const RELATIVE_LINK = /(?<![\w./-])(?:references|scripts)\/[A-Za-z0-9._/-]+/g;

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    it(`${name} is invoked by name only, links resolve, and SKILL.md stays under ${maxBytes} bytes`, () => {
      const skillDir = join(SKILLS_DIR, name);
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

      expect(text, `${name} disable-model-invocation`).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      expect(Buffer.byteLength(text), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);

      for (const link of new Set(text.match(RELATIVE_LINK) ?? [])) {
        expect(existsSync(join(skillDir, link)), `${name} link ${link}`).toBe(true);
      }
    });
  }
});
