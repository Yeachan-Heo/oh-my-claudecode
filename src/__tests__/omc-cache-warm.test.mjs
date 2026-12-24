/* global setInterval, clearInterval */
/**
 * Keep-warm of the prompt cache between turns (OMC_CACHE_WARM=1). After a turn of the main loop whose last request wrote or read the prompt cache,
 * a clock ticks every 10 s and asks a fork of the session for one short answer 90 % of the TTL after the start of the last request of the main loop
 * (or after the last ask), at most OMC_CACHE_WARM_MAX times (one by default). It stops at the cap, 30 minutes after the turn, at a miss, and
 * at the next request of the main loop; the next turn arms it again. The answer never reaches the history. Off unless the switch is 1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';
import { ACTIVE_ENV, fakeDollar, withRows } from './jev-compaction-tail-harness.mjs';

const T0 = Date.parse('2026-12-18T12:00:00Z');
const MIN = 60 * 1000;
const PROMPT = 'Reply OK. No tools.';
const WARM_HIT = { isAnswered: true, text: 'OK', usage: { cache_read_input_tokens: 90000, cache_creation_input_tokens: 0 } };
// The last request of a turn that wrote the five-minute cache, and of one that wrote only the one-hour cache.
const WROTE_5M = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 95000, cache_creation: { ephemeral_5m_input_tokens: 95000, ephemeral_1h_input_tokens: 0 } };
const WROTE_1H = { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 95000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 95000 } };
// The host's TurnUsage: the cache is not split by lifetime, so a write or a read alone arms the keep-warm.
const TURN_WROTE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 95000, model: 'sonnet' };
const TURN_READ = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90000, cache_creation_input_tokens: 0, model: 'sonnet' };
const TURN_IDLE = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: 'sonnet' };

function hooksWith() {
  const handlers = {};
  register((event, ...rest) => { handlers[event] = rest.at(-1); });
  return handlers;
}

// A host of one session: the fork answers with `reply()` and the time of each ask is kept (ms from T0); $.clock.every is an interval of the faked timers.
function hostWith(env, reply = () => WARM_HIT) {
  const forkAt = [];
  const fake = fakeDollar({ env: { ...ACTIVE_ENV, ...env }, messages: withRows([]), fork: () => { forkAt.push(Date.now() - T0); return reply(); } });
  fake.$.clock.every = vi.fn((ms, fn) => { const t = setInterval(fn, ms); return { cancel: () => clearInterval(t) }; });
  fake.$.session.messages = vi.fn(fake.$.session.messages);
  return { ...fake, forkAt };
}

// The request the step handler wraps: an iterable with no step events that ends with its result (the usage the request reports).
const requestOf = (usage) => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: { usage } }) }) });

// A request of the main loop (turn.step) that carries `usage`; it must yield no step events.
async function step(handlers, host, usage, agentId) {
  for await (const event of handlers['turn.step'](host.$, { agentId }, () => requestOf(usage))) throw new Error(`unexpected step event ${event}`);
}

// A turn of the main loop: its request, then the turn ends (turn.complete).
async function turn(handlers, host, usage, agentId) {
  await step(handlers, host, usage, agentId);
  await handlers['turn.complete'](host.$, { isAborted: false, agentId }, async () => 'ok');
}

const sec = (...s) => s.map((x) => x * 1000);

describe('OMC_CACHE_WARM=1 keeps the prompt cache warm after a turn of the main loop', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
  afterEach(() => { vi.useRealTimers(); });

  it('asks once by default, 270 s after the start of the last request, with the warm prompt', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
    expect(host.calls.fork).toEqual([{ prompt: PROMPT }]);
  });

  it('with OMC_CACHE_WARM_MAX=6 asks every 270 s and at most 6 times within 30 minutes of silence', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_CACHE_WARM_MAX: '6' });
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270, 540, 810, 1080, 1350, 1620));
    expect(host.calls.fork).toEqual(Array(6).fill({ prompt: PROMPT }));
  });

  it('a request that runs 200 s asks once, 270 s after its start, before its TTL ends', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    const handlers = hooksWith();
    const slow = { [Symbol.asyncIterator]: () => ({ next: async () => { await vi.advanceTimersByTimeAsync(200 * 1000); return { done: true, value: { usage: WROTE_5M } }; } }) };
    for await (const event of handlers['turn.step'](host.$, {}, () => slow)) throw new Error(`unexpected step event ${event}`);
    await handlers['turn.complete'](host.$, { isAborted: false }, async () => 'ok');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it('stops at OMC_CACHE_WARM_MAX asks', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_CACHE_WARM_MAX: '2' });
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270, 540));
  });

  it('asks at 90 % of OMC_CACHE_WARM_TTL_S and stops 30 minutes after the turn', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_CACHE_WARM_TTL_S: '600', OMC_CACHE_WARM_MAX: '6' });
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(host.forkAt).toEqual(sec(540, 1080, 1620));
  });

  it('a turn of the user restarts the window: a second turn gives six more asks', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_CACHE_WARM_MAX: '6' });
    const handlers = hooksWith();
    await turn(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(810 * 1000);
    await turn(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270, 540, 810, 1080, 1350, 1620, 1890, 2160, 2430));
  });

  it.each([
    ['a read of zero', { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }],
    ['a read below the write', { cache_read_input_tokens: 1000, cache_creation_input_tokens: 5000 }],
    ['no usage at all', undefined],
  ])('stops at the first miss (%s) until the next turn', async (_name, usage) => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_CACHE_WARM_MAX: '6' }, () => ({ isAnswered: true, text: 'OK', usage }));
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it('a turn that wrote only the one-hour cache arms no clock and asks nothing', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, WROTE_1H);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.$.clock.every).not.toHaveBeenCalled();
    expect(host.forkAt).toEqual([]);
  });

  it('without the split by lifetime (TurnUsage), a turn that wrote the cache arms the clock and asks at 270 s', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, TURN_WROTE);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it('without the split by lifetime, a turn that only read the cache arms the clock too', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, TURN_READ);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it.each([
    ['no cache write or read', TURN_IDLE],
    ['no usage at all', undefined],
  ])('a turn with %s arms no clock', async (_name, usage) => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, usage);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.$.clock.every).not.toHaveBeenCalled();
    expect(host.forkAt).toEqual([]);
  });

  it('a request of the main loop ends the window before the first ask', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    const handlers = hooksWith();
    await turn(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(100 * 1000);
    await step(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual([]);
  });

  it('a subagent turn arms no clock', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, WROTE_5M, 'sub-1');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.$.clock.every).not.toHaveBeenCalled();
    expect(host.forkAt).toEqual([]);
  });

  it('the answers do not touch the messages of the session', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    await turn(hooksWith(), host, WROTE_5M);
    const before = host.$.session.messages.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toHaveLength(1);
    expect(host.$.session.messages.mock.calls.length).toBe(before);
  });

  it('a request of a subagent during the pause does not end it', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    const handlers = hooksWith();
    await turn(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(100 * 1000);
    await step(handlers, host, WROTE_5M, 'sub-1');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it('a request of a subagent with a one-hour write before the turn ends does not stop the arming', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    const handlers = hooksWith();
    await step(handlers, host, WROTE_5M);
    await step(handlers, host, WROTE_1H, 'sub-1');
    await handlers['turn.complete'](host.$, { isAborted: false }, async () => 'ok');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
  });

  it('a turn end with no request of the main loop (the keep-warm answer) arms no new pause', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1' });
    const handlers = hooksWith();
    await turn(handlers, host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(270 * 1000);
    expect(host.forkAt).toEqual(sec(270));
    await handlers['turn.complete'](host.$, { isAborted: false }, async () => 'ok');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual(sec(270));
    expect(host.$.clock.every).toHaveBeenCalledTimes(1);
  });

  it('a compaction of the main loop ends the pause', async () => {
    const host = hostWith({ OMC_CACHE_WARM: '1', OMC_JEV: undefined });
    const handlers = hooksWith();
    await turn(handlers, host, WROTE_5M);
    expect(host.$.clock.every).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100 * 1000);
    await handlers['session.compact'](host.$, { trigger: 'host' }, async () => 'built-in');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.forkAt).toEqual([]);
  });

  it.each([[{}], [{ OMC_CACHE_WARM: '0' }]])('without the switch set to 1 (%o) no clock is armed', async (env) => {
    const host = hostWith(env);
    await turn(hooksWith(), host, WROTE_5M);
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(host.$.clock.every).not.toHaveBeenCalled();
    expect(host.forkAt).toEqual([]);
  });
});
