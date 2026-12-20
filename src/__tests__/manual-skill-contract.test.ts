// Contract for manual-only skills (disable-model-invocation: true): each listed skill must stay manual-only, keep its
// relative references/ and scripts/ links resolvable, and stay under its size budget. Each skill's owner adds its own
// entry; the lead merges the lists on integration.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SKILLS_DIR = join(import.meta.dirname, '..', '..', 'skills');
const RELATIVE_LINK = /(?:^|[\s`("'/])((?:references|scripts)\/[A-Za-z0-9_./-]+)/g;

export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'actions-audit', maxBytes: 7000 },
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'goal-draft', maxBytes: 9500 },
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
});

describe('actions-audit --report-only and decision log', () => {
  const text = readFileSync(join(ROOT, 'skills', 'actions-audit', 'SKILL.md'), 'utf8');

  it('writes the decision log under the OMC state root, only when the decision file is ignored', () => {
    expect(text).toContain('.omc/state/actions-audit/decisions.md');
    expect(text).toContain('git check-ignore -q .omc/state/actions-audit/decisions.md');
    expect(text).toContain('git add -p <file>');
    expect(text).not.toContain('git add <file>`');
    expect(text).not.toContain('.omc/actions-audit/decisions.md');
  });

  it('skips the unstage and log steps under --report-only', () => {
    expect(text).toContain('Without `--report-only`, unstage');
    expect(text).toContain('Without `--report-only`, append');
  });

  it('rejects under --report-only when an item fails, and names no claude -p consumer', () => {
    expect(text).toContain('when `--report-only` is set and any item fails');
    expect(text).not.toContain('claude -p');
  });

  it('leaves version-controlled project skills under .omc/skills/ staged', () => {
    expect(text).toContain('except the version-controlled `.omc/skills/`');
    expect(text).toContain('A version-controlled generated companion that the build verifies stays staged');
  });
});
