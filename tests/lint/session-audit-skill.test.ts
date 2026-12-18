import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const skillBody = readFileSync(join(root, 'skills', 'session-audit', 'SKILL.md'), 'utf8');
const frontmatter = skillBody.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? '';
const bangLines = skillBody.split(/\r?\n/).filter((line) => line.startsWith('!'));

describe('session-audit skill', () => {
  it('is a manual fork skill that runs the critic and is limited to one script for Bash', () => {
    expect(frontmatter).toMatch(/^name: session-audit$/m);
    expect(frontmatter).toMatch(/^disable-model-invocation: true$/m);
    expect(frontmatter).toMatch(/^context: fork$/m);
    expect(frontmatter).toMatch(/^agent: oh-my-claudecode:critic$/m);
    expect(frontmatter).toMatch(/^allowed-tools: Bash\(node \*\/scripts\/session-audit-bundle\.mjs \*\)$/m);
    expect(frontmatter).not.toMatch(/Bash\(node \*\)/);
    expect(frontmatter).toMatch(/^disallowed-tools: Write, Edit, WebFetch, WebSearch, Agent$/m);
  });

  it('names the four verdict words of the audit profile', () => {
    for (const word of ['OKAY', 'ITERATE', 'REJECT', 'INSUFFICIENT_EVIDENCE']) expect(skillBody).toContain(word);
  });

  it('keeps $ARGUMENTS out of the shell line that starts with a bang', () => {
    expect(bangLines).toHaveLength(1);
    expect(bangLines[0]).toContain('${CLAUDE_SKILL_DIR}/../../scripts/session-audit-bundle.mjs');
    expect(bangLines[0]).not.toContain('$ARGUMENTS');
    expect(skillBody).toContain('Focus: $ARGUMENTS');
  });

  it('is listed on the plugin surface', () => {
    const plugin = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { skills: string[] };
    expect(plugin.skills).toContain('./skills/session-audit/');
  });
});
