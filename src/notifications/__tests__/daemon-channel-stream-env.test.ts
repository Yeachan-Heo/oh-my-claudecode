import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMinimalDaemonEnv } from '../reply-listener.js';

const KEYS = ['OMC_CHANNEL_STREAM', 'OMC_CHANNEL_TYPING_INTERVAL_S'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('reply daemon environment for the channel stream', () => {
  it('passes the stream switch and the typing interval to the daemon child', () => {
    process.env.OMC_CHANNEL_STREAM = 'progress,typing';
    process.env.OMC_CHANNEL_TYPING_INTERVAL_S = '4';
    const env = createMinimalDaemonEnv();
    expect(env.OMC_CHANNEL_STREAM).toBe('progress,typing');
    expect(env.OMC_CHANNEL_TYPING_INTERVAL_S).toBe('4');
  });

  it('leaves both out when they are not set', () => {
    delete process.env.OMC_CHANNEL_STREAM;
    delete process.env.OMC_CHANNEL_TYPING_INTERVAL_S;
    const env = createMinimalDaemonEnv();
    expect(env).not.toHaveProperty('OMC_CHANNEL_STREAM');
    expect(env).not.toHaveProperty('OMC_CHANNEL_TYPING_INTERVAL_S');
  });
});

describe('OMC_* inventory for the channel stream', () => {
  it('lists both names, classed by the rule in the inventory (internal until docs name them)', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const inventory = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', '..', '..', 'tests', 'fixtures', 'omc-env-inventory.json'), 'utf-8'),
    ) as { variables: Array<{ name: string; class: string }> };
    for (const name of KEYS) {
      expect(['public', 'internal']).toContain(inventory.variables.find((entry) => entry.name === name)?.class);
    }
  });
});
