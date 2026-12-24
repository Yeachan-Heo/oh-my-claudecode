import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(import.meta.dirname, '../..');
const SKILL = readFileSync(join(REPO_ROOT, 'skills', 'goal-draft', 'SKILL.md'), 'utf8');

describe('goal-draft skill', () => {
  it('is named goal-draft in its frontmatter', () => {
    expect(SKILL).toMatch(/^name: goal-draft$/m);
  });

  it('never relies on a propose_goal tool, which Claude Code does not have', () => {
    expect(SKILL).not.toContain('propose_goal');
  });

  it('validates the drafted condition with omc goal check before hand-off', () => {
    expect(SKILL).toContain('omc goal check');
  });

  it('hands the condition to the user as a /goal line and never runs /goal itself', () => {
    expect(SKILL).toContain('/goal <');
    expect(SKILL).toContain('Do not run /goal yourself.');
  });

  it('names no paths of the maintainer machine', () => {
    expect(SKILL).not.toMatch(/\/var\/tmp|\/root\//);
  });

  it('names no model.goal* settings, which Claude Code does not read', () => {
    expect(SKILL).not.toMatch(/goalMax|model\.goal/);
  });

  it('states the real Goal bounds: /goal clear and no turn or time ceiling', () => {
    expect(SKILL).toContain('/goal clear');
    expect(SKILL).toContain('no turn or time ceiling');
    expect(SKILL).not.toContain('Goal token budget');
    expect(SKILL).not.toContain('until a limit is hit');
  });
});
