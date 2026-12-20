/**
 * Contract for manual-only skills (disable-model-invocation: true). Each entry of MANUAL_SKILLS, sorted by name, must
 * declare the flag, link only to references/ and scripts/ files that exist, and keep its SKILL.md below maxBytes.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');

// Manually invoked skills (`disable-model-invocation: true`), one per line,
// sorted by name. `maxBytes` caps the SKILL.md size.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'api-design', maxBytes: 4000 },
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'goal-draft', maxBytes: 9500 },
  { name: 'graph-design', maxBytes: 8000 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'refine', maxBytes: 6000 },
  { name: 'string-review', maxBytes: 4000 },
  { name: 'test-failures', maxBytes: 4000 },
];

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const RELATIVE_LINK = /(?:^|[\s(`'"])((?:references|scripts)\/[\w./-]+)/g;

function linksIn(text: string): string[] {
  return [...text.matchAll(RELATIVE_LINK)].map((match) => (match[1] ?? '').replace(/\.+$/, ''));
}

describe('manual skill contract', () => {
  it('lists skills sorted by name', () => {
    const names = MANUAL_SKILLS.map((skill) => skill.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });

  for (const { name, maxBytes } of MANUAL_SKILLS) {
    const skillDir = join(ROOT, 'skills', name);
    const skillPath = join(skillDir, 'SKILL.md');
    const text = readFileSync(skillPath, 'utf8');

    it(`${name}: declares disable-model-invocation: true`, () => {
      const frontmatter = text.match(FRONTMATTER)?.[1] ?? '';
      expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    });

    it(`${name}: every relative references/ and scripts/ link exists`, () => {
      const missing = linksIn(text).filter((link) => !existsSync(join(skillDir, link)));
      expect(missing).toEqual([]);
    });

    it(`${name}: SKILL.md stays below ${maxBytes} bytes`, () => {
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(maxBytes);
    });
  }
});
