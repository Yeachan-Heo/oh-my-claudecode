import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '../../skills');

/** Skills that are invoked only by the user (`disable-model-invocation: true`). */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'test-audit', maxBytes: 4096 },
];

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)(
    '$name is user-invoked, links only to existing files, and stays under its size limit',
    ({ name, maxBytes }) => {
      const dir = join(SKILLS_DIR, name);
      const text = readFileSync(join(dir, 'SKILL.md'), 'utf8');

      expect(text).toMatch(/^disable-model-invocation: true$/m);

      for (const [link] of text.matchAll(/(?:references|scripts)\/[\w-]+(?:\.[\w-]+)*/g)) {
        expect(existsSync(join(dir, link)), `${link} is linked from SKILL.md but missing`).toBe(
          true,
        );
      }

      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(maxBytes);
    },
  );
});
