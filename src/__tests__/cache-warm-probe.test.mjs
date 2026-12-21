/* global setTimeout */
/**
 * The probe of the keep-warm idea (tools/diagnostics/cache-warm-probe): whether a fork of the session reads the prompt cache of the
 * conversation, and whether the first real turn after the pause reads it too. The verdict is a ratio of the context the fork read.
 */
import { describe, expect, it } from 'vitest';

import { forkProbe, register, verdict } from '../../tools/diagnostics/cache-warm-probe/probe.mjs';

const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

function probeHost({ tokens = 95000, read = 90000, write = 0 } = {}) {
  const calls = { fork: [] };
  const $ = {
    session: { usage: async () => ({ context: { tokens, window: 200000 } }) },
    model: {
      fork: async (opts) => { calls.fork.push(opts); return { isAnswered: true, text: 'OK', usage: { cache_read_input_tokens: read, cache_creation_input_tokens: write } }; },
    },
  };
  return { $, calls };
}

describe('verdict', () => {
  it('is viable when the fork reads at least 90 % of the context', () => {
    expect(verdict({ contextTokens: 95000, cacheRead: 90000 })).toEqual({ viable: true, ratio: 0.947 });
  });

  it('is not viable when the fork reads nothing', () => {
    expect(verdict({ contextTokens: 95000, cacheRead: 0 })).toEqual({ viable: false, ratio: 0 });
  });

  it('is not viable without a context to compare with', () => {
    expect(verdict({ contextTokens: 0, cacheRead: 90000 })).toEqual({ viable: false, ratio: 0 });
  });
});

describe('forkProbe', () => {
  it('asks a fork with the warm prompt and reads the cache of its answer against the context', async () => {
    const host = probeHost({ tokens: 95000, read: 90000, write: 0 });
    expect(await forkProbe(host.$)).toEqual({ contextTokens: 95000, forkRead: 90000, forkWrite: 0, viable: true, ratio: 0.947 });
    expect(host.calls.fork).toEqual([{ prompt: 'Reply OK. No tools.' }]);
  });

  it('is not viable when the fork reads 0 tokens', async () => {
    const host = probeHost({ tokens: 95000, read: 0, write: 95000 });
    expect(await forkProbe(host.$)).toMatchObject({ forkRead: 0, viable: false, ratio: 0 });
  });
});

describe('register', () => {
  it('forks once 270 s after the first turn, then logs what the first main-loop request read from the cache', async () => {
    const host = probeHost({ tokens: 95000, read: 90000, write: 0 });
    const timers = [];
    const logs = [];
    host.$.clock = { after: (ms, fn) => { timers.push({ ms, fn }); return { cancel: () => {} }; } };
    host.$.ui = { log: (text) => logs.push(JSON.parse(text)) };
    const handlers = {};
    register((event, ...rest) => { handlers[event] = rest.at(-1); });

    await handlers['turn.complete'](host.$, { agentId: undefined }, async () => 'ok');
    expect(timers.map((t) => t.ms)).toEqual([270000]);
    timers[0].fn();
    await settle();
    expect(logs).toEqual([{ probe: 'cache-warm', step: 'fork', contextTokens: 95000, forkRead: 90000, forkWrite: 0, viable: true, ratio: 0.947 }]);

    const usage = { input_tokens: 10, cache_read_input_tokens: 90000, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 } };
    // The request the step handler wraps: an iterable with no step events that ends with the usage of the request.
    const request = () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: { usage } }) }) });
    for await (const event of handlers['turn.step'](host.$, {}, request)) throw new Error(`unexpected step event ${event}`);
    for await (const event of handlers['turn.step'](host.$, {}, request)) throw new Error(`unexpected step event ${event}`);
    expect(logs).toHaveLength(2);
    expect(logs[1]).toEqual({ probe: 'cache-warm', step: 'turn', usage });
  });
});
