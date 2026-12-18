import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

/** Manual skills: `disable-model-invocation: true`, linked files exist, SKILL.md stays under maxBytes. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'agent-mailbox', maxBytes: 4096 },
];

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is manual, its linked files exist and its size is bounded', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const skillPath = join(skillDir, 'SKILL.md');
    expect(existsSync(skillPath), `${name} SKILL.md`).toBe(true);

    const content = readFileSync(skillPath, 'utf-8');
    expect(content, `${name} disable-model-invocation`).toMatch(/^disable-model-invocation:\s*true\s*$/m);

    const links = [...content.matchAll(/\b((?:references|scripts)\/[A-Za-z0-9._/-]+)/g)].map((match) => match[1]);
    for (const link of new Set(links)) {
      expect(existsSync(join(skillDir, link)), `${name} links ${link}`).toBe(true);
    }

    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
