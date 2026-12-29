// Reproduction test for the claude worker launch contract (src/team/model-contract.ts).
// Pure function test: no process is spawned.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getContract } from '../../team/model-contract.js';

let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env.ANTHROPIC_API_KEY;
});

afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe('claude worker launch args: --bare must not disable team worker hooks', () => {
  it('[D05888] [D219-N2] [D219-N3] a leader ANTHROPIC_API_KEY does not switch claude workers to --bare', () => {
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    const args = getContract('claude').buildLaunchArgs(undefined, undefined, []);
    expect(args).not.toContain('--bare');
  });
});
