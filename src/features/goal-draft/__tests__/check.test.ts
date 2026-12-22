import { describe, expect, it } from 'vitest';
import { checkGoalCondition } from '../check.js';

const GOOD =
  'Outcome: checkout API p95 is below 250 ms. ' +
  'Done when: 1) `npm run bench:checkout` exits 0 and prints p95 below 250 (paste the line); 2) `npm test` exits 0 (paste the summary). ' +
  'Must not: change the benchmark, skip tests, push. ' +
  'Budget: or stop after 20 turns. ' +
  'On block: report the measured p95 and the blocker. ' +
  'Context: none.';

/** Pads GOOD with a trailing Context word so the whole condition has exactly `length` characters. */
function padTo(length: number): string {
  return `${GOOD} ${'x'.repeat(length - GOOD.length - 1)}`;
}

describe('checkGoalCondition', () => {
  it('accepts a complete condition without errors or warnings', () => {
    const result = checkGoalCondition(GOOD);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('reports each missing required label', () => {
    const result = checkGoalCondition('make checkout faster');
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('missing: Outcome');
    expect(result.errors).toContain('missing: Done when');
  });

  it('refuses a subjective word in Done when', () => {
    const text = GOOD.replace(
      '2) `npm test` exits 0 (paste the summary).',
      '2) `npm test` exits 0 (paste the summary); 3) the code is robust.',
    );
    expect(checkGoalCondition(text).errors).toEqual(['subjective: robust']);
  });

  it('warns, without failing, when the turn clause is absent', () => {
    const result = checkGoalCondition(GOOD.replace('Budget: or stop after 20 turns. ', ''));
    expect(result.ok).toBe(true);
    expect(result.warnings.some((warning) => warning.startsWith('no turn clause'))).toBe(true);
  });

  it('accepts exactly 4000 characters and refuses 4001', () => {
    expect(checkGoalCondition(padTo(4000)).ok).toBe(true);
    expect(checkGoalCondition(padTo(4001)).errors.join('\n')).toContain('too long');
  });

  it('refuses an unresolved TODO marker as needing clarification', () => {
    const result = checkGoalCondition(GOOD.replace('the blocker.', '<TODO: the blocker>.'));
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('Needs clarification');
  });

  it('requires exactly one Outcome', () => {
    const result = checkGoalCondition(GOOD.replace('Done when:', 'Outcome: again. Done when:'));
    expect(result.errors.join('\n')).toContain('Outcome appears 2 times');
  });

  it('allows irreversible actions only inside Must not', () => {
    const result = checkGoalCondition(
      GOOD.replace('2) `npm test` exits 0 (paste the summary).', '2) `npm publish` exits 0 (paste the summary).'),
    );
    expect(result.errors.join('\n')).toContain('irreversible action outside Must not: publish');
  });

  it('refuses a completion condition that waits for the user to confirm', () => {
    const result = checkGoalCondition(
      GOOD.replace('2) `npm test` exits 0 (paste the summary).', '2) the reviewer approves after the user confirms.'),
    );
    expect(result.errors.join('\n')).toContain('not a completion condition');
  });

  it('requires Done when items numbered 1), 2), ... in order', () => {
    const result = checkGoalCondition(GOOD.replace('2) `npm test`', '3) `npm test`'));
    expect(result.errors).toEqual(['Done when items must be numbered 1), 2), ... in order']);
  });

  it('requires a command, an exit code, or a paste request in Done when', () => {
    const result = checkGoalCondition(
      GOOD.replace(/Done when: .*? Must not:/, 'Done when: 1) the feature works; 2) the docs read well. Must not:'),
    );
    expect(result.errors.join('\n')).toContain('needs a command in backticks, an exit code, or a paste request');
  });

  it('requires Budget or On block', () => {
    const text = GOOD.replace('Budget: or stop after 20 turns. ', '').replace(
      'On block: report the measured p95 and the blocker. ',
      '',
    );
    expect(checkGoalCondition(text).errors).toContain('missing: Budget or On block');
  });

  it('checks every Done when section and refuses a second one', () => {
    const result = checkGoalCondition(GOOD.replace('Must not:', 'Done when: the result is robust. Must not:'));
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      'Done when appears 2 times; write exactly one',
      'Done when has no numbered items (1) 2) ...)',
      'Done when needs a command in backticks, an exit code, or a paste request',
      'subjective: robust',
    ]);
  });
});
