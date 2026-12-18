import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Manual skills: `disable-model-invocation: true`, so their descriptions never
 * trigger the skill on their own. One entry per line, sorted by name; each
 * entry sets the byte ceiling for its SKILL.md.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'team-report', maxBytes: 4096 },
];

const __dirname = dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = join(__dirname, '..', '..', 'skills');
const LINK = /\b((?:references|scripts)\/[A-Za-z0-9._/-]+)/g;

describe('manual skill contract', () => {
  it('lists manual skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    describe(name, () => {
      const skillDir = join(SKILLS_DIR, name);
      const skillFile = join(skillDir, 'SKILL.md');

      it('is manual-only', () => {
        expect(existsSync(skillFile), `${name} SKILL.md exists`).toBe(true);
        expect(readFileSync(skillFile, 'utf8')).toMatch(/^disable-model-invocation: true$/m);
      });

      it('resolves every relative references/ and scripts/ link', () => {
        const body = readFileSync(skillFile, 'utf8');
        for (const match of body.matchAll(LINK)) {
          expect(existsSync(join(skillDir, match[1])), `${name} link ${match[1]}`).toBe(true);
        }
      });

      it('stays below its byte ceiling', () => {
        expect(Buffer.byteLength(readFileSync(skillFile, 'utf8')), `${name} SKILL.md bytes`).toBeLessThan(maxBytes);
      });
    });
  }
});
