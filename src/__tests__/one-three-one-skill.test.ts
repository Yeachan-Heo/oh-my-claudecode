import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_PATH = join(import.meta.dirname, '..', '..', 'skills', 'one-three-one', 'SKILL.md');
const REQUIRED_SECTIONS = ['Recommendation', 'Definition of Done', 'Implementation Plan'] as const;

// Counts the distinct option labels (A, B, C) and checks the required sections.
// Labels and section names count only at the start of a line, so prose that
// merely mentions them is ignored.
export function checkOneThreeOne(text: string): { ok: boolean; options: number } {
  const letters = new Set<string>();
  for (const match of text.matchAll(/^(?:#+\s*)?\**Option ([ABC])\b/gm)) {
    letters.add(match[1]);
  }
  const sectionsPresent = REQUIRED_SECTIONS.every((section) =>
    new RegExp(`^(?:#+\\s*)?\\**${section}\\b`, 'm').test(text),
  );
  return { ok: letters.size === 3 && sectionsPresent, options: letters.size };
}

describe('one-three-one skill brief', () => {
  const shipped = readFileSync(SKILL_PATH, 'utf8');

  it('the shipped skill has three options and every required section', () => {
    expect(checkOneThreeOne(shipped)).toEqual({ ok: true, options: 3 });
  });

  it('a brief without Option C fails with two options', () => {
    const text = shipped
      .split('\n')
      .filter((line) => !/^\*\*Option C\b/.test(line))
      .join('\n');
    expect(checkOneThreeOne(text)).toEqual({ ok: false, options: 2 });
  });

  it('a brief without an Implementation Plan section fails', () => {
    const text = shipped
      .split('\n')
      .filter((line) => !/^\*\*Implementation Plan\b/.test(line))
      .join('\n');
    expect(checkOneThreeOne(text)).toEqual({ ok: false, options: 3 });
  });
});
