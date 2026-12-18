import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Skills that are run by hand only: each one has disable-model-invocation: true,
// its relative references/ and scripts/ links resolve, and its SKILL.md stays
// under maxBytes. One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'agent-reproduce-align', maxBytes: 8192 },
  { name: 'agent-reproduce-feature', maxBytes: 8192 },
];

// A relative link starts at the beginning of a token: after whitespace, a
// backtick, a quote, an opening parenthesis, a closing brace of a variable such
// as ${CLAUDE_SKILL_DIR}, or a slash after it.
const RELATIVE_LINK = /(?:^|[\s`"'(}/])((?:references|scripts)\/[A-Za-z0-9_./-]+)/gm;

function skillDir(name: string): string {
  return join(REPO_ROOT, 'skills', name);
}

function readSkill(name: string): string {
  return readFileSync(join(skillDir(name), 'SKILL.md'), 'utf-8');
}

function frontmatter(text: string): string {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) throw new Error('SKILL.md is missing YAML frontmatter');
  return match[1];
}

function relativeLinks(text: string): string[] {
  const links = new Set<string>();
  for (const match of text.matchAll(RELATIVE_LINK)) {
    links.add(match[1].replace(/\.+$/, ''));
  }
  return [...links].sort();
}

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      it('disables model invocation', () => {
        expect(frontmatter(readSkill(name))).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const links = relativeLinks(readSkill(name));
        expect(links.length).toBeGreaterThan(0);
        for (const link of links) {
          expect(existsSync(join(skillDir(name), link)), link).toBe(true);
        }
      });

      it(`keeps SKILL.md under ${maxBytes} bytes`, () => {
        expect(Buffer.byteLength(readSkill(name), 'utf-8')).toBeLessThan(maxBytes);
      });
    });
  }
});
