import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

// Manual skills (disable-model-invocation: true) are invisible to the model.
// Each part that adds one lists it here, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'ux-adversary', maxBytes: 5000 },
  { name: 'web-dogfood', maxBytes: 5500 },
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');
const RELATIVE_LINK = /\b(?:references|scripts)\/[\w/-]+(?:\.[\w-]+)*/g;

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is a manual skill within its size budget', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const skillPath = join(skillDir, 'SKILL.md');
    const text = readFileSync(skillPath, 'utf-8');

    expect(text).toContain('disable-model-invocation: true');
    expect(statSync(skillPath).size).toBeLessThan(maxBytes);
  });

  it.each(MANUAL_SKILLS)('$name resolves every references/ and scripts/ link', ({ name }) => {
    const skillDir = join(SKILLS_DIR, name);
    const links = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8').match(RELATIVE_LINK) ?? [];

    for (const link of links) {
      expect(existsSync(join(skillDir, link)), `${name} link ${link}`).toBe(true);
    }
  });
});
