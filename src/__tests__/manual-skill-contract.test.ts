import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Skills the model must not invoke on its own. One entry per line, sorted by name; each entry is a SKILL.md
 * size ceiling in bytes. The lead resolves this list on integration.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'plan-attest', maxBytes: 1280 },
];

const root = process.cwd();

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is manual, small and links only existing files', ({ name, maxBytes }) => {
    const dir = join(root, 'skills', name);
    const file = join(dir, 'SKILL.md');
    expect(existsSync(file), `${name} has SKILL.md`).toBe(true);

    const source = readFileSync(file, 'utf8');
    expect(source, `${name} is disable-model-invocation`).toMatch(/^disable-model-invocation:\s*true$/m);
    expect(statSync(file).size, `${name} SKILL.md size`).toBeLessThan(maxBytes);

    for (const [link] of source.matchAll(/\b((?:references|scripts)\/[\w./-]+)/g)) {
      expect(existsSync(join(dir, link)), `${name} links ${link}`).toBe(true);
    }
  });
});
