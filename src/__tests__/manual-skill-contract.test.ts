import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

// Manual skills declare `disable-model-invocation: true`, so they stay out of the
// always-on listing. One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'mcp-call', maxBytes: 4096 },
];

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  it.each(MANUAL_SKILLS)('$name is manual, within its byte budget and links only existing files', ({ name, maxBytes }) => {
    const text = readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf-8');

    expect(parseFrontmatter(text).metadata['disable-model-invocation'], `${name} disable-model-invocation`).toBe('true');
    expect(Buffer.byteLength(text), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);

    const links = new Set([...text.matchAll(/(?:references|scripts)\/[\w./-]+/g)].map((match) => match[0]));
    for (const link of links) {
      expect(existsSync(join(SKILLS_DIR, name, link)), `${name} links ${link}`).toBe(true);
    }
  });
});
