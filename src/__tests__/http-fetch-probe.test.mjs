/**
 * The probe of the request compression (tools/diagnostics/http-fetch-probe): fake http.fetch events, no network. It reports
 * whether the engine's requests reach a mod, and passes every event on unchanged.
 */
import { describe, expect, it } from 'vitest';

import { observe, register, reportLines, toolResultCount } from '../../tools/diagnostics/http-fetch-probe/http-fetch-probe.mjs';

const ENGINE = { plugin: 'engine', tier: 'core' };
const MESSAGES = 'https://api.anthropic.com/v1/messages';
const body = (results) => JSON.stringify({
  model: 'm',
  messages: [
    { role: 'user', content: 'task' },
    { role: 'user', content: results.map((text, i) => ({ type: 'tool_result', tool_use_id: `t${i}`, content: text })) },
  ],
});

describe('toolResultCount', () => {
  it('counts the tool_result blocks of every message and nothing else', () => {
    expect(toolResultCount({ messages: [{ role: 'user', content: 'x' }, { role: 'user', content: [{ type: 'tool_result' }, { type: 'text' }] }, { role: 'assistant', content: [{ type: 'tool_result' }] }] })).toBe(2);
    expect(toolResultCount({})).toBe(0);
  });
});

describe('observe', () => {
  it('reads the origin of the next call and the blocks of the body', () => {
    const e = { url: MESSAGES, init: { body: body(['a', 'b', 'c']) } };
    expect(observe(e, Object.assign(() => {}, { origin: ENGINE }))).toEqual({ engine: true, coreSeen: true, messages: true, blocks: 3 });
  });

  it('marks a body that is not JSON with -1 blocks and a call without an origin as not from the engine', () => {
    expect(observe({ url: 'https://example.com/x', init: { body: 'not json' } }, () => {})).toEqual({ engine: false, coreSeen: false, messages: false, blocks: -1 });
  });
});

describe('reportLines', () => {
  it('prints the guard line when no request of the engine to the messages endpoint came', () => {
    expect(reportLines([{ engine: false, coreSeen: false, messages: false, blocks: -1 }])).toEqual(['guard: events not delivered']);
  });

  it('prints the core origin, the request count and the blocks of the last request', () => {
    const seen = [
      { engine: true, coreSeen: true, messages: true, blocks: 1 },
      { engine: true, coreSeen: true, messages: true, blocks: 3 },
    ];
    expect(reportLines(seen)).toEqual([
      'core origin seen: true',
      'engine requests to the messages endpoint: 2',
      'tool_result blocks in the last request: 3',
    ]);
  });
});

describe('register', () => {
  function wired() {
    const handlers = {};
    register((event, hook) => { handlers[event] = hook; });
    return handlers;
  }

  it('passes every http.fetch on unchanged and writes the report at the end of a turn', async () => {
    const handlers = wired();
    const lines = [];
    const $ = { ui: { log: (line) => lines.push(line) } };
    const e = { url: MESSAGES, init: { body: body(['a', 'b', 'c']) } };
    const next = Object.assign(async (sent) => ({ sent }), { origin: ENGINE });
    const answer = await handlers['http.fetch']($, e, next);
    expect(answer.sent).toBe(e);
    await handlers['turn.complete']($, {}, async () => 'done');
    expect(lines).toEqual([
      'core origin seen: true',
      'engine requests to the messages endpoint: 1',
      'tool_result blocks in the last request: 3',
    ]);
  });

  it('says the events were not delivered when only other calls came', async () => {
    const handlers = wired();
    const lines = [];
    const $ = { ui: { log: (line) => lines.push(line) } };
    await handlers['http.fetch']($, { url: 'https://example.com/', init: { body: '{}' } }, async (sent) => sent);
    await handlers['turn.complete']($, {}, async () => 'done');
    expect(lines).toEqual(['guard: events not delivered']);
  });
});
