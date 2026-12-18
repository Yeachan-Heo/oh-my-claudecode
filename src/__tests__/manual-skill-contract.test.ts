/**
 * Contract for manual skills (`disable-model-invocation: true`): a skill is listed here with the byte budget of its
 * SKILL.md. Each skill adds its own entry, one per line, sorted by name.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'merge-gate', maxBytes: 8192 },
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(ROOT, 'skills', name);
      const skillFile = join(skillDir, 'SKILL.md');

      it('is not model-invocable', () => {
        expect(readFileSync(skillFile, 'utf8')).toMatch(/^disable-model-invocation: true$/m);
      });

      it('stays under its byte budget', () => {
        expect(statSync(skillFile).size).toBeLessThan(maxBytes);
      });

      it('links only to files that exist', () => {
        const text = readFileSync(skillFile, 'utf8');
        const links = [...text.matchAll(/(?:references|scripts)\/[\w./-]+/g)].map((match) => match[0]);
        for (const link of links) {
          expect(existsSync(join(skillDir, link)), link).toBe(true);
        }
      });
    });
  }
});
