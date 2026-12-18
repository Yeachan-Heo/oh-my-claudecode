import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..', 'skills');

// Skills that only run on an explicit request (`disable-model-invocation: true`). Each entry bounds the size of its SKILL.md.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'project-journey', maxBytes: 12288 },
];

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('keeps $name manual, its linked files present and its SKILL.md under the size bound', ({ name, maxBytes }) => {
    const dir = join(SKILLS_DIR, name);
    const skillFile = join(dir, 'SKILL.md');
    const text = readFileSync(skillFile, 'utf-8');
    expect(text).toMatch(/^disable-model-invocation: true$/m);
    expect(statSync(skillFile).size).toBeLessThan(maxBytes);
    const links = new Set(text.match(/(?<![\w/.-])(?:references|scripts)\/[\w./-]*[\w]/g) ?? []);
    for (const link of links) {
      expect(existsSync(join(dir, link)), `${name} links ${link}`).toBe(true);
    }
  });
});
