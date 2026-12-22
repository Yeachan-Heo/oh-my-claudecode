import { describe, expect, it } from 'vitest';
import { renderAccountPool, type AccountPoolView } from '../accounts-pool.js';
import { truncateLineToMaxWidth } from '../render.js';

// A terminal 80 columns wide: the HUD truncates each segment that does not fit it.
const WIDTH = 80;
const session = '3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f';

describe('account pool line at 80 columns', () => {
  it('keeps the free account and the notice file whole through the HUD truncation', () => {
    const view: AccountPoolView = {
      accountId: 'anthropic-work-main',
      mode: 'auto',
      benched: { reason: 'limit', reset: Date.UTC(2026, 11, 22, 12) },
      lastChange: null,
      notice: {
        session,
        account: 'anthropic-work-main',
        next: 'anthropic-personal',
        command: `OMC_PROVIDER_PROFILE='default' '/usr/bin/node' '/home/user/.claude/plugins/omc/scripts/provider/provider-accounts-launch.cjs' --resume-on anthropic-personal --session ${session}`,
      },
      gatewayDown: false,
    };
    const line = renderAccountPool(view);
    // The whole line is wider than the terminal, so the HUD wraps it at the segment separators.
    expect(line.length).toBeGreaterThan(WIDTH);
    const segments = line.split(' | ');
    for (const segment of segments) expect(truncateLineToMaxWidth(segment, WIDTH)).toBe(segment);
    expect(segments.some((segment) => segment.includes('free account: anthropic-personal'))).toBe(true);
    expect(segments).toContain(`full command: notices/${session}.json`);
  });
});
