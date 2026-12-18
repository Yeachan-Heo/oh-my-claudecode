/**
 * Contract for manual skills: skills that run only when the user invokes them by name. Each one sets
 * disable-model-invocation, links only files that exist, and stays below its size budget.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'media-gen', maxBytes: 8192 },
];

const SKILLS_DIR = resolve(import.meta.dirname, '../../skills');

/** Relative links to a references/ or scripts/ file, as written in the skill text (in backticks or in markdown links). */
const RELATIVE_LINK = /(?:^|[^\w/.-])((?:references|scripts)\/[\w./-]+)/g;

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillFile = join(skillDir, 'SKILL.md');
      const text = readFileSync(skillFile, 'utf-8');

      it('disables model invocation in its frontmatter', () => {
        expect(text).toMatch(/^disable-model-invocation:\s*true\s*$/m);
      });

      it('links only references and scripts that exist', () => {
        const links = [...text.matchAll(RELATIVE_LINK)].map((match) => match[1]);
        for (const link of links) {
          expect(existsSync(join(skillDir, link)), `${name} links ${link}`).toBe(true);
        }
      });

      it('stays below its size budget', () => {
        expect(Buffer.byteLength(text), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
      });
    });
  }
});
