import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkGoalCondition } from '../../../features/goal-draft/check.js';
import { goalCommand, renderGoalCheck } from '../goal.js';

const PASSING = 'Outcome: a. Done when: 1) `npm test` exits 0. Must not: push. Budget: or stop after 20 turns. On block: report. Context: none.';
const REFUSED = 'make checkout faster';

describe('renderGoalCheck', () => {
  it('prints ok and the character count for a passing condition', () => {
    const text = renderGoalCheck(checkGoalCondition(PASSING), false);
    expect(text).toContain('goal check: ok');
    expect(text).toContain(`${PASSING.length} characters`);
  });

  it('prints refused and each error for a failing condition', () => {
    const text = renderGoalCheck(checkGoalCondition(REFUSED), false);
    expect(text).toContain('goal check: refused');
    expect(text).toContain('error: missing: Outcome');
  });

  it('prints the result as JSON when asked', () => {
    const parsed = JSON.parse(renderGoalCheck(checkGoalCondition(REFUSED), true)) as {
      ok: boolean;
      errors: string[];
    };
    expect(parsed.ok).toBe(false);
    expect(parsed.errors).toContain('missing: Outcome');
  });
});

describe('omc goal check', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('exits 1 for a refused condition and prints its errors', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await goalCommand().parseAsync(['check', REFUSED], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(log.mock.calls.map((call) => call.join(' ')).join('\n')).toContain('missing: Outcome');
  });

  it('leaves the exit code unset for a passing condition', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await goalCommand().parseAsync(['check', PASSING], { from: 'user' });
    expect(process.exitCode).toBeUndefined();
  });
});
