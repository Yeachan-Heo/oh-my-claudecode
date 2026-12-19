import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '..', '..');

/**
 * Skills that load only on explicit invocation (`disable-model-invocation: true`).
 * Each entry caps the SKILL.md size; relative references/ and scripts/ links must exist.
 */
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'goal-draft', maxBytes: 9500 },
];

function skillDir(name: string): string {
  return join(REPO_ROOT, 'skills', name);
}

describe('manual skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is explicit-only and within its size budget', ({ name, maxBytes }) => {
    const path = join(skillDir(name), 'SKILL.md');
    expect(existsSync(path), `${name}/SKILL.md must exist`).toBe(true);
    const text = readFileSync(path, 'utf8');
    expect(text, `${name} must set disable-model-invocation: true`).toMatch(/^disable-model-invocation: true$/m);
    expect(Buffer.byteLength(text, 'utf8'), `${name}/SKILL.md bytes`).toBeLessThan(maxBytes);
  });

  it.each(MANUAL_SKILLS)('$name links only to references and scripts that exist', ({ name }) => {
    const text = readFileSync(join(skillDir(name), 'SKILL.md'), 'utf8');
    const links = [...text.matchAll(/\b((?:references|scripts)\/[\w./-]+)/g)].map((m) => m[1].replace(/\.+$/, ''));
    for (const link of links) {
      expect(existsSync(join(skillDir(name), link)), `${name} links to missing ${link}`).toBe(true);
    }
  });
});
