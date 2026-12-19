// Contract for manual-only skills (disable-model-invocation: true): each listed skill must stay manual-only, keep its
// relative references/ and scripts/ links resolvable, and stay under its size budget. Each skill's owner adds its own
// entry; the lead merges the lists on integration.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '..', '..', 'skills');
const RELATIVE_LINK = /(?:^|[\s`("'/])((?:references|scripts)\/[A-Za-z0-9_./-]+)/g;

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'doc-sync', maxBytes: 8192 },
  { name: 'docs-audit', maxBytes: 8192 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'screenpipe', maxBytes: 4096 },
];

describe('manual-only skill contract', () => {
  it.each(MANUAL_SKILLS)('$name is manual-only, resolves its relative links, and stays under its size budget', ({ name, maxBytes }) => {
    const skillDir = join(SKILLS_DIR, name);
    const source = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');

    expect(source, `${name} must declare disable-model-invocation: true`).toContain('disable-model-invocation: true');
    expect(Buffer.byteLength(source), `${name} SKILL.md size`).toBeLessThan(maxBytes);

    const links = new Set([...source.matchAll(RELATIVE_LINK)].map((match) => match[1]));
    for (const link of links) {
      expect(existsSync(join(skillDir, link)), `${name} links to missing ${link}`).toBe(true);
    }
  });

  it('keeps the manual skill list sorted with unique names', () => {
    const names = MANUAL_SKILLS.map((s) => s.name);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });
});
