import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');

/** Skills hidden from model invocation. One entry per line, sorted by name. */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'refactor', maxBytes: 6144 },
];

describe.each(MANUAL_SKILLS)('manual skill $name', ({ name, maxBytes }) => {
  const skillDir = join(REPO_ROOT, 'skills', name);
  const source = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');

  it('is hidden from model invocation', () => {
    expect(source).toMatch(/^disable-model-invocation:\s*true\s*$/m);
  });

  it(`keeps SKILL.md under ${maxBytes} bytes`, () => {
    expect(Buffer.byteLength(source, 'utf8')).toBeLessThan(maxBytes);
  });

  it('links only to references and scripts that exist', () => {
    const links = [...source.matchAll(/(?:^|[\s(`[])((?:references|scripts)\/[\w./-]+)/g)].map((match) => match[1]);
    for (const link of links) {
      expect(existsSync(join(skillDir, link)), `${link} is linked from SKILL.md`).toBe(true);
    }
  });
});
