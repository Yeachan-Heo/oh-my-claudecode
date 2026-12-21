import { describe, it, expect, vi } from 'vitest';

// The SessionStart hook loads core.ts, and core.ts must not load the installer graph behind auto-update.js.
// The mock throws if anything imports that module.
vi.mock('../../../features/auto-update.js', () => {
  throw new Error('features/auto-update.js was loaded by the beads context core');
});

import { buildBeadsContext, getBeadsContextConfig, getBeadsInstructions } from '../core.js';
import { BEADS_INSTRUCTIONS } from '../constants.js';

describe('beads context core', () => {
  it('loads without the installer graph and returns the beads instructions', () => {
    expect(getBeadsInstructions('beads')).toBe(BEADS_INSTRUCTIONS);
  });

  it('reads the context config from a parsed config, with the defaults', () => {
    expect(getBeadsContextConfig({ taskTool: 'beads' })).toEqual({
      taskTool: 'beads',
      injectInstructions: true,
      useMcp: false,
    });
  });

  it('prints the prime output for taskTool beads', () => {
    const config = getBeadsContextConfig({ taskTool: 'beads' });
    expect(buildBeadsContext(config, () => ({ ok: true, context: 'PRIME' }))).toBe('PRIME');
  });
});
