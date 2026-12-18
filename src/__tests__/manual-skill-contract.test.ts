// Contract for skills that run only when a user invokes them (disable-model-invocation: true). Each entry names one such
// skill and the byte limit of its SKILL.md. Every entry is checked for the manual flag, for existing relative links to
// references/ and scripts/, and for the size limit.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..');

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'code-wiki', maxBytes: 8000 },
];

// Relative links to references/ or scripts/ written as a Markdown link target or as a backticked path.
const RELATIVE_LINK = /(?:\]\(|`)((?:references|scripts)\/[^)\s`"'#>]+)/g;

function skillDir(name: string): string {
  return join(REPO_ROOT, 'skills', name);
}

function skillSource(name: string): string {
  return readFileSync(join(skillDir(name), 'SKILL.md'), 'utf8');
}

describe('manual skill contract', () => {
  it('lists manual skills by name, one entry per line, sorted', () => {
    const names = MANUAL_SKILLS.map((entry) => entry.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      it('is marked manual in its frontmatter', () => {
        expect(skillSource(name)).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('points only at references and scripts that exist', () => {
        const links = [...skillSource(name).matchAll(RELATIVE_LINK)].map((match) => match[1]);
        for (const link of links) {
          expect(existsSync(join(skillDir(name), link)), `${name} links to missing ${link}`).toBe(true);
        }
      });

      it(`keeps SKILL.md under ${maxBytes} bytes`, () => {
        expect(Buffer.byteLength(skillSource(name), 'utf8')).toBeLessThan(maxBytes);
      });
    });
  }
});
