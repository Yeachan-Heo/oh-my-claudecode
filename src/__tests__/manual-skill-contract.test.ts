import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SKILLS_DIR = join(ROOT, 'skills');

// Manual-only skills (`disable-model-invocation: true`). Each entry sets the
// byte limit for its SKILL.md. Entries are sorted by name.
export const MANUAL_SKILLS: Array<{ name: string; maxBytes: number }> = [
  { name: 'actions-audit', maxBytes: 7000 },
  { name: 'blue-green-deploy', maxBytes: 6000 },
  { name: 'bot-webhook-ui', maxBytes: 4000 },
  { name: 'co-change', maxBytes: 6000 },
  { name: 'code-wiki', maxBytes: 8000 },
  { name: 'curate-skills', maxBytes: 3000 },
  { name: 'data-analysis', maxBytes: 4500 },
  { name: 'eval-integrity', maxBytes: 5000 },
  { name: 'goal-draft', maxBytes: 9500 },
  { name: 'manager', maxBytes: 8192 },
  { name: 'moonshot', maxBytes: 3000 },
  { name: 'one-three-one', maxBytes: 3000 },
  { name: 'pr-program', maxBytes: 8192 },
  { name: 'repo-health', maxBytes: 6000 },
  { name: 'screenpipe', maxBytes: 4096 },
];

// Returns one message per violated rule; an empty list means the skill passes.
export function manualSkillViolations(skillDir: string, text: string, maxBytes: number): string[] {
  const violations: string[] = [];
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  if (!/^disable-model-invocation:\s*true\s*$/m.test(frontmatter)) {
    violations.push('frontmatter lacks disable-model-invocation: true');
  }
  for (const [, link] of text.matchAll(/\b((?:references|scripts)\/[\w./-]+)/g)) {
    const target = link.replace(/\.+$/, '');
    if (!existsSync(join(skillDir, target))) {
      violations.push(`missing link target: ${target}`);
    }
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes >= maxBytes) {
    violations.push(`SKILL.md is ${bytes} bytes; limit is below ${maxBytes}`);
  }
  return violations;
}

describe('manual skill contract', () => {
  for (const { name, maxBytes } of MANUAL_SKILLS) {
    it(`${name} is manual-only, has resolving links, and stays under ${maxBytes} bytes`, () => {
      const skillDir = join(SKILLS_DIR, name);
      const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
      expect(manualSkillViolations(skillDir, text, maxBytes)).toEqual([]);
    });
  }

  it('reports a manual skill whose frontmatter drops disable-model-invocation', () => {
    const skillDir = join(SKILLS_DIR, 'one-three-one');
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf8').replace(
      /^disable-model-invocation: true\r?\n/m,
      '',
    );
    expect(manualSkillViolations(skillDir, text, 3000)).toContain(
      'frontmatter lacks disable-model-invocation: true',
    );
  });
});

describe('actions-audit --report-only and decision log', () => {
  const text = readFileSync(join(ROOT, 'skills', 'actions-audit', 'SKILL.md'), 'utf8');

  it('writes the decision log under the OMC state root, only when .omc/ is ignored', () => {
    expect(text).toContain('.omc/state/actions-audit/decisions.md');
    expect(text).toContain('git check-ignore -q .omc/');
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
});
