import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

// Skills that are invoked only by hand (`disable-model-invocation: true`), with the
// largest allowed SKILL.md size in bytes. One entry per line, sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'webchat', maxBytes: 1400 },
];

function frontmatterOf(content: string): string {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return match ? match[1] : '';
}

describe.each(MANUAL_SKILLS)('manual skill $name', ({ name, maxBytes }) => {
  const skillDir = join(SKILLS_DIR, name);
  const skillPath = join(skillDir, 'SKILL.md');

  it('declares disable-model-invocation: true', () => {
    expect(frontmatterOf(readFileSync(skillPath, 'utf-8'))).toMatch(/^disable-model-invocation:\s*true\s*$/m);
  });

  it('links only to references and scripts that exist', () => {
    const content = readFileSync(skillPath, 'utf-8');
    const links = content.match(/(?:references|scripts)\/[^\s)`'"]+/g) ?? [];
    for (const link of links) {
      expect(existsSync(join(skillDir, link)), `${name} links to ${link}`).toBe(true);
    }
  });

  it('stays within its byte budget', () => {
    expect(statSync(skillPath).size).toBeLessThanOrEqual(maxBytes);
  });
});
