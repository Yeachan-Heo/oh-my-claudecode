import { afterEach, describe, expect, it } from 'vitest';
import { requiredReviews } from '../artifacts.js';

const ENV = 'OMC_ULTRAGOAL_STRICT_REVIEWERS';

describe('OMC_ULTRAGOAL_STRICT_REVIEWERS', () => {
  afterEach(() => {
    delete process.env[ENV];
  });

  it('keeps the default reviewers when the variable is unset', () => {
    delete process.env[ENV];
    expect(requiredReviews()).toEqual([
      { role: 'code-reviewer', verdict: 'APPROVE' },
      { role: 'architect', verdict: 'CLEAR' },
    ]);
  });

  it('refuses a value that names no role, instead of requiring no review at all', () => {
    for (const value of [',', ' , ', ' ,, ']) {
      process.env[ENV] = value;
      expect(() => requiredReviews()).toThrow(/OMC_ULTRAGOAL_STRICT_REVIEWERS/);
    }
  });

  it('replaces the default list with the roles it names', () => {
    process.env[ENV] = 'critic';
    expect(requiredReviews()).toEqual([{ role: 'critic', verdict: 'APPROVE' }]);
  });
});
