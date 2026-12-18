/**
 * Contract for manual-only skills: each is invoked by the user through
 * /oh-my-claudecode:<name>, never by the model, so its SKILL.md may keep full
 * prose. Every entry must declare disable-model-invocation, link only to files
 * that exist, and stay under its byte budget. Entries are sorted by name.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'find-simplifications', maxBytes: 6000 },
  { name: 'repo-hygiene', maxBytes: 6000 },
  { name: 'tech-debt-audit', maxBytes: 6000 },
];

function skillDir(name: string): string {
  return join(SKILLS_DIR, name);
}

function frontmatterOf(source: string): Record<string, unknown> {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error('SKILL.md has no frontmatter block');
  return yaml.load(match[1]) as Record<string, unknown>;
}

/** Relative `references/...` and `scripts/...` paths a SKILL.md points at, without trailing punctuation. */
function relativeLinks(source: string): string[] {
  const found = source.match(/\b(?:references|scripts)\/[\w./-]+/g) ?? [];
  return [...new Set(found.map((link) => link.replace(/[./]+$/, '')))];
}

describe('manual skill contract', () => {
  it('lists manual skills sorted by name, one entry each', () => {
    const names = MANUAL_SKILLS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(MANUAL_SKILLS)('$name: SKILL.md is manual-only, its links exist, and it is under budget', ({ name, maxBytes }) => {
    const skillPath = join(skillDir(name), 'SKILL.md');
    expect(existsSync(skillPath), `${name} SKILL.md exists`).toBe(true);

    const source = readFileSync(skillPath, 'utf8');
    expect(frontmatterOf(source)['disable-model-invocation'], `${name} disable-model-invocation`).toBe(true);

    for (const link of relativeLinks(source)) {
      expect(existsSync(join(skillDir(name), link)), `${name} links to ${link}`).toBe(true);
    }

    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
