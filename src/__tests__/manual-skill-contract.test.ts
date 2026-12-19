import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFrontmatter } from '../utils/frontmatter.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

/** Manual-only skills (`disable-model-invocation: true`), one per line, sorted by name. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'adversarial-qa', maxBytes: 6500 },
  { name: 'ccg', maxBytes: 700 },
  { name: 'deep-dive', maxBytes: 700 },
  { name: 'find-simplifications', maxBytes: 6000 },
  { name: 'learner', maxBytes: 700 },
  { name: 'mcp-setup', maxBytes: 700 },
  { name: 'merge-readiness', maxBytes: 700 },
  { name: 'omc-reference', maxBytes: 700 },
  { name: 'omc-teams', maxBytes: 700 },
  { name: 'prompt-craft', maxBytes: 5120 },
  { name: 'refactor', maxBytes: 6144 },
  { name: 'repo-hygiene', maxBytes: 6000 },
  { name: 'sciomc', maxBytes: 700 },
  { name: 'tech-debt-audit', maxBytes: 6000 },
  { name: 'test-audit', maxBytes: 4096 },
  { name: 'ultraqa', maxBytes: 700 },
  { name: 'ultrawork', maxBytes: 700 },
  { name: 'writer-memory', maxBytes: 700 },
];

// Relative links to bundled files, e.g. `references/scan.md` or `scripts/run.mjs`.
const RELATIVE_LINK = /(?<![\w./-])((?:references|scripts)\/[\w./-]+)/g;

describe('manual skill contract', () => {
  it('lists manual skills sorted by name, one entry each', () => {
    const names = MANUAL_SKILLS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it.each(MANUAL_SKILLS)('$name is manual-only, links to existing files, and stays small', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const skillPath = join(skillDir, 'SKILL.md');
    const source = readFileSync(skillPath, 'utf-8');
    const { metadata, body } = parseFrontmatter(source);

    expect(metadata['disable-model-invocation'], `${name} disable-model-invocation`).toBe('true');

    for (const match of body.matchAll(RELATIVE_LINK)) {
      const target = join(skillDir, match[1]);
      expect(existsSync(target), `${name} links to missing ${match[1]}`).toBe(true);
    }

    expect(statSync(skillPath).size, `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
  });
});
