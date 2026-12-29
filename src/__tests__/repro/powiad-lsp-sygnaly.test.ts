import { describe, expect, it } from 'vitest';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

describe('[D06202] importing the CLI command modules leaves process signal handlers alone', () => {
  it('does not add SIGINT, SIGTERM or SIGHUP listeners when the CLI command modules load', async () => {
    const before = SIGNALS.map((signal) => process.listenerCount(signal));
    await import('../../cli/commands/capabilities.js');
    const after = SIGNALS.map((signal) => process.listenerCount(signal));
    expect(after).toEqual(before);
  });
});
