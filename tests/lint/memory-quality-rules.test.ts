import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SKILLS_WITH_WRITE_RULES = ['remember', 'skillify'];
const REQUIRED_RULE_PHRASES = ['environment-dependent', 'negative claim', 'exactly one store'];

function rulesSection(skill: string): string {
  const source = readFileSync(join(REPO_ROOT, 'skills', skill, 'SKILL.md'), 'utf8');
  const start = source.search(/^## Rules\s*$/m);
  if (start === -1) throw new Error(`${skill} SKILL.md has no "## Rules" section`);
  const rest = source.slice(start + 1);
  const next = rest.search(/^## /m);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

describe('memory write quality rules', () => {
  it.each(SKILLS_WITH_WRITE_RULES)('%s Rules section carries the write-quality phrases', (skill) => {
    const section = rulesSection(skill);
    for (const phrase of REQUIRED_RULE_PHRASES) {
      expect(section, `${skill} Rules is missing "${phrase}"`).toContain(phrase);
    }
  });
});
