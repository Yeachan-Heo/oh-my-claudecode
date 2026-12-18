/**
 * Contract for skills that only the user invokes (`disable-model-invocation: true`): their SKILL.md stays under a byte
 * limit, declares the flag, and every relative `references/` or `scripts/` link it names exists.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

/** Manual skills, one entry per line, sorted by name. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'dream', maxBytes: 3200 },
];

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(SKILLS_DIR, name);

    it(`${name} declares disable-model-invocation: true in its frontmatter`, () => {
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
      expect(frontmatter).toMatch(/^disable-model-invocation:\s*true\s*$/m);
    });

    it(`${name} links only to references and scripts that exist`, () => {
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      const links = [...text.matchAll(/(?:^|[\s(`'"])((?:\.\/)?(?:references|scripts)\/[^\s)`'"]+)/g)].map((match) =>
        match[1].replace(/^\.\//, ''),
      );
      for (const link of links) {
        expect(existsSync(join(skillDir, link)), `${name} links to ${link}`).toBe(true);
      }
    });

    it(`${name} SKILL.md stays below ${maxBytes} bytes`, () => {
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(maxBytes);
    });
  }
});
