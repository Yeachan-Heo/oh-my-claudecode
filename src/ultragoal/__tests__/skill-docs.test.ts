import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const SKILL = readFileSync(join(process.cwd(), 'skills', 'ultragoal', 'SKILL.md'), 'utf8');

describe('ultragoal skill: releasing a blocked goal', () => {
  it('names only the failed checkpoint as the release, with the evidence it requires', () => {
    expect(SKILL).not.toContain('(or `blocked`)');
    expect(SKILL).toMatch(/checkpoint --goal-id <id> --status failed --evidence <text>/);
  });

  it('starts the new subgoal by its id, since complete-goals alone starts the first pending goal', () => {
    expect(SKILL).toMatch(/complete-goals <new-goal-id>/);
    expect(SKILL).not.toContain('which starts the new subgoal');
  });
});

describe('ultragoal skill: plan id in parallel sessions', () => {
  it('says that the plan is recorded under the host session id too, not only under OMC_SESSION_ID', () => {
    expect(SKILL).not.toContain('only when `OMC_SESSION_ID` is set');
    expect(SKILL).toMatch(/CLAUDE_CODE_SESSION_ID/);
  });
});
