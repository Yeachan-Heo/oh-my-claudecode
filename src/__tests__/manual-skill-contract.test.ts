import { existsSync, readFileSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills');

// Manual skills (disable-model-invocation: true), one entry per line, sorted by name.
// maxBytes is the exclusive upper bound for SKILL.md.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'moonshot', maxBytes: 3000 },
];

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf-8');
}

function frontmatterOf(content: string): Record<string, unknown> {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    throw new Error('SKILL.md has no frontmatter block');
  }
  return yaml.load(match[1]) as Record<string, unknown>;
}

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      it('is manual-only', () => {
        expect(frontmatterOf(readSkill(name))['disable-model-invocation']).toBe(true);
      });

      it('keeps SKILL.md under its byte budget', () => {
        expect(Buffer.byteLength(readSkill(name), 'utf-8')).toBeLessThan(maxBytes);
      });

      it('links only to existing references and scripts', () => {
        const links = readSkill(name).match(/\b(?:references|scripts)\/[\w./-]+/g) ?? [];
        for (const link of links) {
          const relative = link.replace(/\.$/, '');
          expect(existsSync(join(SKILLS_DIR, name, relative)), `${name} link ${relative}`).toBe(true);
        }
      });
    });
  }
});
