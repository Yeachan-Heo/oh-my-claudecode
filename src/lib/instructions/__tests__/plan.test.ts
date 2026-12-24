import { describe, expect, it } from 'vitest';
import { planInstructionFile } from '../plan.js';
import { INSTRUCTIONS_END, INSTRUCTIONS_START } from '../file.js';

const rules = [
  { id: 'dir-1a2b3c4d', text: 'Use pnpm' },
  { id: 'dir-aaaaaaaa', text: 'Run the tests' },
  { id: 'note-deadbeef', text: 'Prefer small functions' },
];

describe('planInstructionFile', () => {
  it('adds one marked line per rule and reports them as added', () => {
    const plan = planInstructionFile('# Title\n', rules);

    expect(plan.added).toEqual([
      '- Use pnpm <!-- omc:dir-1a2b3c4d -->',
      '- Run the tests <!-- omc:dir-aaaaaaaa -->',
      '- Prefer small functions <!-- omc:note-deadbeef -->',
    ]);
    expect(plan.removed).toEqual([]);
    expect(plan.after.startsWith('# Title\n')).toBe(true);
    expect(plan.after).toContain(`${INSTRUCTIONS_START}\n`);
    expect(plan.after).toContain(`\n${INSTRUCTIONS_END}\n`);
  });

  it('is idempotent: the planned file plans to itself', () => {
    const first = planInstructionFile('# Title\n', rules);
    const second = planInstructionFile(first.after, rules);

    expect(second.after).toBe(first.after);
    expect(second.added).toEqual([]);
    expect(second.removed).toEqual([]);
  });

  it('reports lines that leave the block as removed', () => {
    const current = `${INSTRUCTIONS_START}\n- Old rule <!-- omc:dir-00000000 -->\n${INSTRUCTIONS_END}\n`;
    const plan = planInstructionFile(current, [rules[0]]);

    expect(plan.removed).toEqual(['- Old rule <!-- omc:dir-00000000 -->']);
    expect(plan.added).toEqual(['- Use pnpm <!-- omc:dir-1a2b3c4d -->']);
  });
});
