import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');
const RELATIVE_LINK_PATTERN = /(?:\]\(|`)((?:references|scripts)\/[^)`\s#]+)/g;

// Manual skills (frontmatter disable-model-invocation: true). One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'pr-program', maxBytes: 8192 },
];

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  it.each(MANUAL_SKILLS)('$name is manual, within its byte budget, and links only existing files', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const source = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');

    expect(source).toMatch(/^disable-model-invocation: true$/m);
    expect(Buffer.byteLength(source)).toBeLessThan(maxBytes);
    for (const match of source.matchAll(RELATIVE_LINK_PATTERN)) {
      const target = match[1] ?? '';
      expect(existsSync(join(skillDir, target)), `${target} is linked from ${name}/SKILL.md`).toBe(true);
    }
  });
});
