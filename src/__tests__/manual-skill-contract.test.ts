import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

// Manual-only skills of the E23a part. Sorted by name; one entry per line.
// Each step that adds a manual skill appends its row here.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'api-debug', maxBytes: 7000 },
  { name: 'attach-debugger', maxBytes: 7000 },
];

const LINK_PATTERN = /\]\(((?:references|scripts)\/[^)\s#]+)\)/g;

describe('manual skill contract (E23a)', () => {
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
