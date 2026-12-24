/* global setTimeout */
/**
 * Tests of OMC_JEV_COMPACT_REGRET of hooks/jev-compaction.mjs: a call after a compaction that repeats a call the compaction cut is recorded (shadow), and
 * active keeps its result in the next compaction of the main loop.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, MATCHERS, apiOf, conversation, fakeDollar, hostUsage, load, okResponse, until } from './jev-compaction-tail-harness.mjs';

const RECALL = '/work/notes-3.txt';
// Target 0.1 cuts every result of the first conversation, the level-1 one included (a trace). Target 0.15 cuts the zero-level results but keeps the
// pinned one whole, while the same call without a pin is cut (the pin is what protects it).
const CUT_ALL = { OMC_JEV_COMPACT_TARGET: '0.1' };
const CUT_SOME = { OMC_JEV_COMPACT_TARGET: '0.15' };
const ACTIVE = { ...ACTIVE_ENV, OMC_JEV_COMPACT_REGRET: 'active', ...CUT_ALL };
const SHADOW = { ...ACTIVE_ENV, OMC_JEV_COMPACT_REGRET: 'shadow', ...CUT_ALL };

// Jev's double for the results: the first RESULT-3 is level 1 of 3, every other result is level 0.
const levelOne = (body) => okResponse({
  answers: Object.fromEntries(Object.keys(body.questions).map((name) => [name, { type: 'score', score: /^RESULT-3 /.test(body.state.results[name].result) ? 1 : 0, confidence: 0.9 }])),
});

const ONCE_MORE = `ONCE-MORE ${'y'.repeat(3000)}`;
/** The first conversation, and the one of the second compaction: the same file is read again just before the tail (a result of level 0). */
const first = () => conversation(30);
const again = () => {
  const m = conversation(30);
  m.splice(m.length - 6, 0,
    { role: 'assistant', text: 'Once more.', toolUses: [{ tool_use_id: 'again', tool: 'Read', input: { file_path: RECALL } }] },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'again', text: ONCE_MORE, isError: false }] });
  return m;
};

const passOn = (e) => ({ passed: e });
const summary = async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });

/** A host with the conversation `messages`. `env` is read again by every compaction, so a test may change it between two of them. */
function host(messages, env) {
  const fake = fakeDollar({ env, messages, respond: levelOne, usage: hostUsage(150000) });
  const rehost = (next) => {
    fake.$.session.messages = async (opts) => (opts?.as === 'api' ? apiOf(next) : next);
  };
  return { fake, rehost };
}

/** The records of one event, in the order they were written. */
const eventsOf = (fake, event) => fake.records().filter((r) => r.event === event);

/** One compaction of the main loop; the built-in summary answers the host where the module installs nothing. */
async function compact(handlers, fake, messages) {
  return handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages }), summary);
}

describe('jev-compaction regret watch (OMC_JEV_COMPACT_REGRET)', () => {
  it('active: the call that repeats a cut one is recorded on the 4th call after the compaction, once, and each call passes on its event', async () => {
    const handlers = load();
    const { fake } = host(first(), ACTIVE);
    await compact(handlers, fake, first());
    const compacted = eventsOf(fake, 'compact')[0];
    const events = [
      { tool: 'Read', file_path: '/work/other-1.txt' },
      { tool: 'Read', file_path: '/work/other-2.txt' },
      { tool: 'Read', file_path: '/work/other-3.txt' },
      { tool: 'Read', file_path: RECALL },
    ];
    const outs = events.map((e) => handlers['tool.call'](fake.$, e, passOn));
    expect(outs).toEqual(events.map((e) => ({ passed: e })));
    expect(outs.every((o, i) => o.passed === events[i])).toBe(true);
    await until(() => eventsOf(fake, 'regret').length > 0);
    const regret = eventsOf(fake, 'regret');
    expect(regret).toHaveLength(1);
    expect(regret[0]).toMatchObject({ event: 'regret', tool: 'Read', keep: 'trace', score: 1 / 3, calls_after: 4, compact_ts: compacted.ts, mode: 'active', agent_unknown: true });
  });

  it('active: the result of the repeated call is pinned into the next compaction of the main loop, whole, and the pin is taken once', async () => {
    const handlers = load();
    const env = { ...ACTIVE };
    const { fake, rehost } = host(first(), env);
    await compact(handlers, fake, first());
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: RECALL }, passOn);
    await until(() => eventsOf(fake, 'regret').length > 0);
    // The second compaction cuts zero-level results; without the pin this result would be cut too (the same compaction, no watch, is asserted below).
    Object.assign(env, CUT_SOME);
    rehost(again());
    const second = await compact(handlers, fake, again());
    expect(JSON.stringify(second.messages)).toContain(ONCE_MORE);
    expect(eventsOf(fake, 'compact').at(-1)).toMatchObject({ regret_pinned: 1 });
    // The pins are taken once: a third compaction over the same conversation pins nothing.
    await compact(handlers, fake, again());
    expect(eventsOf(fake, 'compact').at(-1)).not.toHaveProperty('regret_pinned');
  });

  it('active: without the watch the same compaction cuts the repeated result', async () => {
    const handlers = load();
    const { fake } = host(again(), { ...ACTIVE_ENV, OMC_JEV_COMPACT_REGRET: 'active', ...CUT_SOME });
    const out = await compact(handlers, fake, again());
    expect(JSON.stringify(out.messages)).not.toContain(ONCE_MORE);
  });

  it('active: a call that repeats a cut one as the 31st call after the compaction is not recorded', async () => {
    const handlers = load();
    const { fake } = host(first(), ACTIVE);
    await compact(handlers, fake, first());
    for (let k = 1; k <= 30; k++) handlers['tool.call'](fake.$, { tool: 'Read', file_path: `/work/other-${k}.txt` }, passOn);
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: RECALL }, passOn);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(fake, 'regret')).toHaveLength(0);
  });

  it('active: the same file read at another offset is another call and is not recorded', async () => {
    const handlers = load();
    const { fake } = host(first(), ACTIVE);
    await compact(handlers, fake, first());
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: RECALL, offset: 200 }, passOn);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(fake, 'regret')).toHaveLength(0);
  });

  it('shadow: the record is written and the next compaction pins nothing', async () => {
    const handlers = load();
    const { fake, rehost } = host(first(), SHADOW);
    await compact(handlers, fake, first());
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: RECALL }, passOn);
    await until(() => eventsOf(fake, 'regret').length > 0);
    expect(eventsOf(fake, 'regret')[0]).toMatchObject({ event: 'regret', tool: 'Read', keep: 'trace', score: 1 / 3, mode: 'shadow' });
    rehost(again());
    await compact(handlers, fake, again());
    expect(eventsOf(fake, 'compact').at(-1)).not.toHaveProperty('regret_pinned');
  });

  it('off: the call goes on at once, and nothing of $ is read', async () => {
    const handlers = load();
    const { fake } = host(first(), { ...ACTIVE_ENV, ...CUT_ALL });
    await compact(handlers, fake, first());
    // A $ whose every property read throws: the handler must not read any of it without the switch.
    const boom = new Proxy({}, { get() { throw new Error('the watch read $ without the switch'); } });
    const e = { tool: 'Read', file_path: RECALL };
    expect(handlers['tool.call'](boom, e, passOn)).toEqual({ passed: e });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(eventsOf(fake, 'regret')).toHaveLength(0);
  });

  it('active: when the session id changes, no record is written, and a later cut call is not looked at', async () => {
    const handlers = load();
    const { fake } = host(first(), ACTIVE);
    await compact(handlers, fake, first());
    let reads = 0;
    fake.$.session.id = async () => { reads++; return 'sess-2'; };
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: RECALL }, passOn);
    await until(() => reads === 1);
    // The watch ended with the mismatch: another cut call (notes-5 is cut too) is not even looked at.
    handlers['tool.call'](fake.$, { tool: 'Read', file_path: '/work/notes-5.txt' }, passOn);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).toBe(1);
    expect(eventsOf(fake, 'regret')).toHaveLength(0);
  });

  it('registers the watch on exactly the five built-in tools', () => {
    const handlers = load();
    expect(handlers[MATCHERS]['tool.call'].tool).toEqual(['Read', 'Grep', 'Glob', 'Bash', 'WebFetch']);
  });
});
