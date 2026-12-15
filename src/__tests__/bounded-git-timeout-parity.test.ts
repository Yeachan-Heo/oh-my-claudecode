import { describe, expect, it } from 'vitest';

const scriptsModule = '../../scripts/lib/bounded-git-timeout.mjs';

describe('bounded git timeout constants', () => {
  it('keeps the nested-operation timeout equal to the bounded git timeout', async () => {
    const scripts = await import(scriptsModule);
    const runCjs = require('../../scripts/run.cjs');

    expect(scripts.BOUNDED_GIT_TIMEOUT_MS).toBe(2000);
    expect(runCjs.NESTED_OPERATION_TIMEOUT_MS).toBe(scripts.BOUNDED_GIT_TIMEOUT_MS);
  });
});
