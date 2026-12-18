import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(TESTS_DIR, '..', '..', 'skills');

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

describe('eval-integrity skill', () => {
  it('is listed in the manual skill contract', () => {
    const contract = readFileSync(join(TESTS_DIR, 'manual-skill-contract.test.ts'), 'utf8');
    expect(contract).toContain("name: 'eval-integrity'");
  });

  it('is manual-only and disallows Write and Edit in its frontmatter', () => {
    const source = readSkill('eval-integrity');
    const frontmatter = source.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    const parsed = yaml.load(frontmatter) as Record<string, unknown>;
    const disallowed = String(parsed['disallowed-tools'] ?? '').split(/[\s,]+/);

    expect(disallowed).toEqual(expect.arrayContaining(['Write', 'Edit']));
    expect(parsed['disable-model-invocation']).toBe(true);
  });

  it('states the three verdicts as report first lines', () => {
    const body = readSkill('eval-integrity');
    for (const verdict of ['PASS', 'FAIL', 'INCONCLUSIVE']) {
      expect(body).toContain(`**Verdict: ${verdict}**`);
    }
  });

  it('lists exactly eight classes', () => {
    const body = readSkill('eval-integrity');
    const heading = '\n## Eight classes\n';
    const start = body.indexOf(heading);
    expect(start).toBeGreaterThanOrEqual(0);
    const section = body.slice(start + heading.length).split(/^## /m)[0];

    expect(section.match(/^- \*\*/gm)).toHaveLength(8);
  });
});
