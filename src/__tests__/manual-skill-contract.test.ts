import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = resolve(__dirname, '..', '..', 'skills');

// Manual skills (disable-model-invocation: true), sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'eval-integrity', maxBytes: 5000 },
];

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillPath = join(skillDir, 'SKILL.md');

      it('is marked manual-only', () => {
        expect(readFileSync(skillPath, 'utf8')).toContain('disable-model-invocation: true');
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const text = readFileSync(skillPath, 'utf8');
        const links = [
          ...text.matchAll(/\((references\/[\w./-]+)\)/g),
          ...text.matchAll(/\{skill_dir\}\/(scripts\/[\w./-]+)/g),
        ].map((match) => match[1]);
        for (const link of links) {
          expect(existsSync(join(skillDir, link)), link).toBe(true);
        }
      });

      it('stays under its byte limit', () => {
        expect(Buffer.byteLength(readFileSync(skillPath, 'utf8'))).toBeLessThan(maxBytes);
      });
    });
  }
});
