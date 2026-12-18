import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Manual-only skills (`disable-model-invocation: true`). Each entry sets the
// byte limit for its SKILL.md. Entries are sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'one-three-one', maxBytes: 3000 },
];

const SKILLS_DIR = join(import.meta.dirname, '..', '..', 'skills');

// Returns one message per violated rule; an empty list means the skill passes.
export function manualSkillViolations(skillDir: string, text: string, maxBytes: number): string[] {
  const violations: string[] = [];
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter)) {
    violations.push('frontmatter lacks disable-model-invocation: true');
  }
  for (const [, link] of text.matchAll(/\b((?:references|scripts)\/[\w./-]+)/g)) {
    const target = link.replace(/\.+$/, '');
    if (!existsSync(join(skillDir, target))) {
      violations.push(`missing link target: ${target}`);
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes >= maxBytes) {
    violations.push(`SKILL.md is ${bytes} bytes; limit is below ${maxBytes}`);
  }
  return violations;
}

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    it(`${name} is manual-only, has resolving links, and stays under ${maxBytes} bytes`, () => {
      const skillDir = join(SKILLS_DIR, name);
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      expect(manualSkillViolations(skillDir, text, maxBytes)).toEqual([]);
    });
  }

  it('reports a manual skill whose frontmatter drops disable-model-invocation', () => {
    const skillDir = join(SKILLS_DIR, 'one-three-one');
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(
      /^disable-model-invocation: true\r?\n/m,
      '',
    );
    expect(manualSkillViolations(skillDir, text, 3000)).toContain(
      'frontmatter lacks disable-model-invocation: true',
    );
  });
});
