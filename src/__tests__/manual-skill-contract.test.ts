import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

// Skills the user starts by hand (`disable-model-invocation: true`). They stay out of
// the always-on listing, so this contract guards what they keep: the flag, the local
// references and scripts links, and a size cap. One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'mobile-qa', maxBytes: 3072 },
];

const LOCAL_LINK = /\]\((?:\.\/)?((?:references|scripts)\/[^)\s#]+)\)/g;

describe('manual skill contract', () => {
  it('lists each manual skill once, sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);

    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(MANUAL_SKILLS)('$name is hand-only, its local links exist and it stays under its size cap', ({ name, maxBytes }) => {
    const skillPath = join(SKILLS_DIR, name, 'SKILL.md');
    expect(existsSync(skillPath), `${name} SKILL.md exists`).toBe(true);

    const content = readFileSync(skillPath, 'utf-8');
    expect(parseFrontmatter(content).metadata['disable-model-invocation'], `${name} disable-model-invocation`).toBe('true');
    for (const match of content.matchAll(LOCAL_LINK)) {
      expect(existsSync(join(SKILLS_DIR, name, match[1])), `${name} link ${match[1]}`).toBe(true);
    }
    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
