import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SKILL_PATH = join(ROOT, 'skills', 'blue-green-deploy', 'SKILL.md');
const DENY_RULES_PATH = join(ROOT, 'skills', 'blue-green-deploy', 'references', 'deny-rules.json');

const EXPECTED_HEADINGS = ['1. Preflight', '2. Swap', '3. After the swap', '4. Rollback'];
const OPERATOR_SECTIONS = ['2', '4'];
const OPERATOR_LINE = 'Operator runs:';
const DENY_ENTRY = /^Bash\(.+:\*\)$/;

type Problem = { code: 'order' | 'operator-line'; detail: string };

// Splits the body into numbered sections: each chunk starts at a `## N. ` heading.
function numberedSections(text: string): Array<{ number: string; heading: string; body: string }> {
  return text
    .split(/^(?=## \d\. )/m)
    .slice(1)
    .map((chunk) => {
      const heading = chunk.split('\n', 1)[0].replace(/^## /, '').trim();
      return { number: heading.charAt(0), heading, body: chunk };
    });
}

function problemsOf(text: string): Problem[] {
  const problems: Problem[] = [];
  const sections = numberedSections(text);

  const headings = sections.map((section) => section.heading);
  if (headings.join('|') !== EXPECTED_HEADINGS.join('|')) {
    problems.push({ code: 'order', detail: `headings are [${headings.join(', ')}]` });
  }

  for (const section of sections.filter((item) => OPERATOR_SECTIONS.includes(item.number))) {
    const lines = section.body.split('\n');
    let blocks = 0;
    lines.forEach((line, index) => {
      if (line !== '```bash') return;
      blocks += 1;
      let previous = index - 1;
      while (previous >= 0 && lines[previous].trim() === '') previous -= 1;
      if (previous < 0 || lines[previous] !== OPERATOR_LINE) {
        problems.push({ code: 'operator-line', detail: `bash block in "${section.heading}" is not preceded by "${OPERATOR_LINE}"` });
      }
    });
    if (blocks === 0) {
      problems.push({ code: 'operator-line', detail: `"${section.heading}" has no bash block` });
    }
  }

  return problems;
}

// In-memory copy where the sections 2 and 4 trade places.
function withSwappedSections(text: string): string {
  const parts = text.split(/^(?=## \d\. )/m);
  const second = parts.findIndex((part) => part.startsWith('## 2. '));
  const fourth = parts.findIndex((part) => part.startsWith('## 4. '));
  const swapped = [...parts];
  swapped[second] = parts[fourth];
  swapped[fourth] = parts[second];
  return swapped.join('');
}

describe('blue-green-deploy skill', () => {
  const skill = readFileSync(SKILL_PATH, 'utf8');

  it('keeps the four numbered sections in the fixed order', () => {
    expect(problemsOf(skill).filter((problem) => problem.code === 'order')).toEqual([]);
  });

  it('prefixes every bash block in Swap and Rollback with the operator line', () => {
    expect(problemsOf(skill).filter((problem) => problem.code === 'operator-line')).toEqual([]);
  });

  it('parses the deny-rules fragment and keeps each entry in Bash(<command>:*) form', () => {
    const fragment = JSON.parse(readFileSync(DENY_RULES_PATH, 'utf8')) as {
      permissions?: { deny?: unknown };
    };
    const deny = fragment.permissions?.deny;
    expect(Array.isArray(deny)).toBe(true);
    expect((deny as unknown[]).length).toBeGreaterThan(0);
    for (const entry of deny as unknown[]) {
      expect(typeof entry).toBe('string');
      expect(entry as string).toMatch(DENY_ENTRY);
    }
  });

  it('reports an order error when sections 2 and 4 are swapped in memory', () => {
    const swapped = withSwappedSections(skill);
    expect(swapped).not.toBe(skill);
    expect(problemsOf(swapped).map((problem) => problem.code)).toContain('order');
  });
});
