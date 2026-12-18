/**
 * Manual skill contract. Each listed skill is manual-only
 * (`disable-model-invocation: true`), keeps its SKILL.md under maxBytes, and
 * every relative references/ or scripts/ link in it resolves.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
const LINK_PATTERN = /\]\(((?:references|scripts)\/[^)\s]+)\)/g;

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'doc-sync', maxBytes: 8192 },
  { name: 'docs-audit', maxBytes: 8192 },
];

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is manual-only, links resolve, and it stays under its byte limit', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const skillPath = join(skillDir, 'SKILL.md');
    expect(existsSync(skillPath), `${name} SKILL.md exists`).toBe(true);

    const source = readFileSync(skillPath, 'utf8');
    expect(source, `${name} must be manual-only`).toMatch(/^disable-model-invocation: true$/m);
    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);

    for (const [, target] of source.matchAll(LINK_PATTERN)) {
      const linked = resolve(skillDir, target);
      expect(existsSync(linked), `${name} link ${target} resolves`).toBe(true);
    }
  });

  it('keeps the manual skill list sorted with unique names', () => {
    const names = MANUAL_SKILLS.map((s) => s.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });
});
