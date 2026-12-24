import { describe, expect, it } from 'vitest';
import { getBuiltinSkill } from '../../src/features/builtin-skills/skills.js';

function workflow(name: string): string {
  const skill = getBuiltinSkill(name);
  if (!skill) throw new Error(`Missing bundled skill: ${name}`);
  return skill.template.split('## Workflow')[1].replace(/\s+/g, ' ');
}

describe('bundled skill workflow contracts', () => {
  it('keeps the ordinary architect comparison local', () => {
    expect(workflow('architect')).toMatch(/Sketch two structurally distinct shapes.*Pick.*one owner.*callers need to know least/);
  });

  it('replaces only sketch and pick with a design-only arena contest', () => {
    expect(getBuiltinSkill('arena')).toBeDefined();
    const prompt = workflow('architect');
    expect(prompt).toMatch(/Trace.*large or contested design.*`arena` skill instead of steps 2 and 3 only when the user already invoked it or authorized its spending.*design only.*resume at step 4/i);
    expect(prompt).toMatch(/4\. .*Record the decision.*why the loser lost.*accepted-deviations.*5\. .*Hand off.*invariant list.*`execute` brief/);
    expect(prompt).toContain('never an implementation');
  });

  it('allows missed activations and new skills through the reflect filter', () => {
    const filter = workflow('reflect').split('**Filter**')[1].split('**Route each finding**')[0];
    expect(filter).toMatch(/six months.*future agent.*skill the session used.*except.*missed activation.*new skill/i);
  });

  it('assigns the layered walkthrough to a read-only explainer without a fixed report format', () => {
    const prompt = workflow('how');
    expect(prompt).not.toContain('oh-my-claudecode:explore');
    expect(prompt).not.toContain('`general-purpose`');
    expect(prompt).toMatch(/one `oh-my-claudecode:architect` subagent in \*\*explanation mode\*\*.*read-only.*`file:line`.*one paragraph.*main path.*edge cases/i);
  });
});
