import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILL_PATH = join(import.meta.dirname, '..', '..', 'skills', 'one-three-one', 'SKILL.md');

// The text of a level-2 section, from its heading to the next level-2 heading. Empty when the section is missing.
export function sectionOf(text: string, name: string): string {
  const start = text.search(new RegExp(`^## ${name}\\b`, 'm'));
  if (start < 0) return '';
  const rest = text.slice(start + 1);
  const next = rest.search(/^## /m);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

// Counts the distinct option labels (`Option A`, `Option B`, `Option C`) and checks the parts a brief needs.
export function checkOneThreeOne(procedure: string): { ok: boolean; options: number } {
  const letters = new Set(Array.from(procedure.matchAll(/`Option ([ABC])`/g), (match) => match[1]));
  const partsPresent = [
    /\*\*Problem\.\*\*/,
    /\*\*Recommendation\.\*\*/,
    /\*\*Definition of Done\.\*\*/,
    /\*\*Implementation Plan\.\*\*/,
  ].every((part) => part.test(procedure));
  return { ok: letters.size === 3 && partsPresent, options: letters.size };
}

describe('one-three-one skill brief', () => {
  const shipped = readFileSync(SKILL_PATH, 'utf8');
  const procedure = sectionOf(shipped, 'Procedure');

  it('the Procedure section has one problem, three options, a recommendation, a Definition of Done and a plan', () => {
    expect(checkOneThreeOne(procedure)).toEqual({ ok: true, options: 3 });
  });

  it('the Example section names options A, B and C and the parts of a brief', () => {
    const example = sectionOf(shipped, 'Example');
    const options = Array.from(example.matchAll(/\*\*Option ([ABC]):/g), (match) => match[1]);
    const missing = ['**Problem:**', '**Recommendation:**', '**Definition of Done:**', '**Implementation Plan:**'].filter((part) => !example.includes(part));
    expect({ options, missing }).toEqual({ options: ['A', 'B', 'C'], missing: [] });
  });

  it('a procedure without Option C fails with two options', () => {
    expect(checkOneThreeOne(procedure.replace('`Option C`', 'the third option'))).toEqual({ ok: false, options: 2 });
  });

  it('a procedure without an Implementation Plan fails', () => {
    expect(checkOneThreeOne(procedure.replace('**Implementation Plan.**', ''))).toEqual({ ok: false, options: 3 });
  });

  it('a skill without a Procedure section fails', () => {
    const withoutProcedure = shipped.replace(/^## Procedure[\s\S]*?(?=^## )/m, '');
    expect(withoutProcedure).not.toBe(shipped);
    expect(checkOneThreeOne(sectionOf(withoutProcedure, 'Procedure'))).toEqual({ ok: false, options: 0 });
  });
});
