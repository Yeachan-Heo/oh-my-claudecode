/**
 * Contract for manual-only skills (disable-model-invocation: true). Each entry of MANUAL_SKILLS, sorted by name, must
 * declare the flag, link only to references/ and scripts/ files that exist, and keep its SKILL.md below maxBytes.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '../../skills');

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'test-failures', maxBytes: 4000 },
];

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8');
}

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name declares disable-model-invocation: true', ({ name }) => {
    expect(readSkill(name)).toMatch(/^disable-model-invocation:\s*true$/m);
  });

  it.each(MANUAL_SKILLS)('$name links only to existing references and scripts', ({ name }) => {
    const links = [...readSkill(name).matchAll(/\b((?:references|scripts)\/[\w-]+(?:\/[\w-]+)*(?:\.[\w-]+)?)/g)].map(
      (match) => match[1],
    );
    for (const link of links) {
      expect(existsSync(join(SKILLS_DIR, name, link)), `${name} links ${link}`).toBe(true);
    }
  });

  it.each(MANUAL_SKILLS)('$name SKILL.md stays below its byte limit', ({ name, maxBytes }) => {
    expect(Buffer.byteLength(readSkill(name), 'utf8')).toBeLessThan(maxBytes);
  });
});
