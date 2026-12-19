import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

// Manual-only skills: disable-model-invocation true, with a SKILL.md size ceiling in bytes.
// One entry per line, sorted by name. The list holds the manual skills that opted in: each skill's owner adds its own
// entry, so a manual-only skill without an entry is not checked here.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'doc-sync', maxBytes: 8192 },
  { name: 'docs-audit', maxBytes: 8192 },
  { name: 'figma', maxBytes: 3584 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'screenpipe', maxBytes: 4096 },
];

const LINK_RE = /(?:^|[\s(`"'])((?:references|scripts)\/[\w./-]+)/gm;

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  it.each(MANUAL_SKILLS)('$name is manual-only, links resolve, and stays under its size limit', ({ name, maxBytes }) => {
    const dir = join(SKILLS_DIR, name);
    const file = join(dir, 'SKILL.md');
    const text = readFileSync(file, 'utf8');
    const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
    expect(frontmatter, `${name} disable-model-invocation`).toMatch(/^disable-model-invocation:\s*true\s*$/m);
    for (const match of text.matchAll(LINK_RE)) {
      const link = match[1].replace(/\.+$/, '');
      expect(existsSync(join(dir, link)), `${name} links ${link}`).toBe(true);
    }
    expect(statSync(file).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
