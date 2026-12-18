import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Manual skills declare disable-model-invocation: true, so their description never enters model context
// and their body may be longer. One entry per skill, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'prompt-craft', maxBytes: 5 * 1024 },
];

const SKILLS_DIR = join(import.meta.dirname, '../../skills');
// Markdown link targets that point into the skill's own references/ or scripts/ directory.
const RELATIVE_LINK = /\]\(((?:references|scripts)\/[^)\s#]+)\)/g;

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is manual, its relative links exist, and SKILL.md stays under maxBytes', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const source = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');

    expect(source).toMatch(/^disable-model-invocation:\s*true$/m);
    for (const match of source.matchAll(RELATIVE_LINK)) {
      expect(existsSync(join(skillDir, match[1])), `${name} links ${match[1]}`).toBe(true);
    }
    expect(Buffer.byteLength(source), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
