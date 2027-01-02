import { describe, expect, it } from 'vitest';
// @ts-expect-error the script module has no type declarations
import { destructiveCommandTargets } from '../../scripts/git-guardrails.mjs';

// The clock is read once per step of a reading (checkTime). It passes the limit only after this many reads, so a reading that takes more steps ends.
// Reading the values again for each of the 500 commands takes more than this many steps; reading them once takes far fewer.
const STEP_LIMIT = 4_000_000;

describe('git guardrails: the aliases of many values are read within the budget', () => {
  it('reads 10 000 values of one variable and 500 git commands within the step budget', () => {
    const values = Array.from({ length: 10_000 }, (_, i) => `GIT_CONFIG_VALUE_0=v${i}`).join(' ');
    const command = `export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.z ${values}; ${'git z; '.repeat(500)}git reset --hard`;
    const real = Date.now;
    const start = real();
    let reads = 0;
    let labels: string[];
    Date.now = () => (++reads > STEP_LIMIT ? start + 1e9 : start);
    try {
      labels = destructiveCommandTargets(command, process.cwd()).map((target: { label: string }) => target.label);
    } finally {
      Date.now = real;
    }
    expect(labels).toContain('git reset --hard');
    expect(labels).not.toContain('text that takes too long to inspect');
    expect(reads).toBeLessThan(STEP_LIMIT);
  }, 60_000);
});
