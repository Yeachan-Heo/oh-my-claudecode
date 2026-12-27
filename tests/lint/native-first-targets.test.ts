import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Static checks on the skill text only: they show that the named targets exist in the shipped tree,
// not that the model routes a request to them. The routing check is tools/diagnostics/native-first-probe.sh.
const REPO_ROOT = join(import.meta.dirname, '..', '..');
const SKILL_PATH = join(REPO_ROOT, 'skills', 'native-first', 'SKILL.md');
const DEFAULT_SECTION = 'Default: Claude Code native';
const OMC_SECTION = 'OMC path: escalate only when asked';

// Each OMC target the skill names must be mentioned in it and must exist in the shipped tree
// (package.json "files" ships skills/ and agents/, not src/).
const OMC_TARGETS: Array<{ mention: string; file: string; contains?: string }> = [
  { mention: 'oh-my-claudecode:omc-review', file: 'skills/review/SKILL.md', contains: 'name: omc-review' },
  { mention: 'skills/deepinit/', file: 'skills/deepinit/SKILL.md' },
  { mention: 'skills/team/', file: 'skills/team/SKILL.md' },
  { mention: 'team-verify', file: 'skills/team/SKILL.md', contains: 'team-verify' },
  { mention: 'skills/arena/', file: 'skills/arena/SKILL.md' },
  { mention: 'agents/security-reviewer.md', file: 'agents/security-reviewer.md' },
  { mention: 'omc ask', file: 'skills/ask/SKILL.md', contains: 'omc ask ' },
];

function readSkill(): string {
  return readFileSync(SKILL_PATH, 'utf-8');
}

function section(text: string, heading: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`## ${heading}`);
  expect(start, `## ${heading} section`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('native-first skill targets', () => {
  it('names only OMC targets that exist in the tree', () => {
    const skill = readSkill();
    for (const target of OMC_TARGETS) {
      expect(skill, `skill mentions ${target.mention}`).toContain(target.mention);
      const path = join(REPO_ROOT, target.file);
      expect(existsSync(path), `${target.file} exists`).toBe(true);
      if (target.contains) {
        expect(readFileSync(path, 'utf-8'), `${target.file} contains ${target.contains}`).toContain(target.contains);
      }
    }
  });

  it('names no repo-only path, since a plugin install does not ship src/', () => {
    expect(readSkill()).not.toMatch(/\bsrc\//);
  });

  it('keeps init, code review and security review in the native default policy', () => {
    const defaults = section(readSkill(), DEFAULT_SECTION);
    for (const command of ['/init', '/code-review', '/security-review']) {
      expect(defaults, `default policy names ${command}`).toContain(command);
    }
  });

  it('does not claim the model triggers native commands through the Skill tool', () => {
    expect(readSkill()).not.toContain('through the Skill tool');
  });

  it('is manual-only until the routing probe reports, so it does not change every session', () => {
    const frontmatter = readSkill().split('\n---')[0];
    expect(frontmatter).toContain('disable-model-invocation: true');
  });

  it('routes a security review to /security-review and other-model opinions to OMC', () => {
    const defaults = section(readSkill(), DEFAULT_SECTION);
    const securityLine = defaults.split('\n').find((line) => /security review/i.test(line));
    expect(securityLine, 'default security review line').toBeDefined();
    expect(securityLine).toContain('/security-review');

    const omc = section(readSkill(), OMC_SECTION);
    const otherModelsLine = omc.split('\n').find((line) => /other models/i.test(line));
    expect(otherModelsLine, 'OMC other-models line').toBeDefined();
    for (const target of ['omc ask', 'arena', 'security-reviewer']) {
      expect(otherModelsLine, `other-models line names ${target}`).toContain(target);
    }
  });
});
