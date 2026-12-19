import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const skillBody = readFileSync(join(root, 'skills', 'tune', 'SKILL.md'), 'utf8');
const frontmatter = skillBody.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';

describe('tune skill', () => {
  it('is a manual skill that only runs omc tune and shows its output', () => {
    expect(frontmatter).toMatch(/^name: tune$/m);
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toMatch(/^allowed-tools: Bash\(omc tune \*\)$/m);
    expect(skillBody).toContain('omc tune $ARGUMENTS');
    expect(skillBody).toContain('Show the output exactly as it was printed.');
  });

  it('runs confirm and reject only when the user names the correction', () => {
    expect(skillBody).toMatch(/`confirm` and `reject` only when the user names the correction/);
  });

  it('is listed on the plugin surface', () => {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };
    expect(plugin.skills).toContain('./skills/tune/');
  });
});
