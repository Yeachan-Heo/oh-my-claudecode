import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Manual skills (disable-model-invocation: true). One entry per skill, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [{ name: 'visual-qa', maxBytes: 8000 }];

const SKILLS_DIR = join(process.cwd(), 'skills');

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)(
    '$name is manual-only, links only to existing files, and stays under its byte limit',
    ({ name, maxBytes }) => {
      const skillDir = join(SKILLS_DIR, name);
      const body = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
      expect(body).toMatch(/^disable-model-invocation: true$/m);
      expect(Buffer.byteLength(body, 'utf-8')).toBeLessThan(maxBytes);
      for (const match of body.matchAll(/(?:references|scripts)\/[A-Za-z0-9._/-]+/g)) {
        expect(existsSync(join(skillDir, match[0])), `${name} link ${match[0]}`).toBe(true);
      }
    }
  );
});
