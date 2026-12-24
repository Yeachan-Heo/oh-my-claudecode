/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs short copies with the head and the tail of a result (OMC_JEV_COMPACT_SHORT_TAIL=1): a copy of a Bash or
 * PowerShell result, or of an errored one, keeps its first 180 and last 120 characters; a copy is never shortened again. Without the variable the
 * copy is unchanged. Units are called through their named exports; the end-to-end cases drive register(on) with a fake `$`, as the host does.
 */

import { describe, expect, it } from 'vitest';

import { register, shortText } from '../../hooks/jev-compaction.mjs';

const ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', OMC_JEV_COMPACT_SHORT_TAIL: '1' };
const LOG = Array.from({ length: 5000 }, (_, i) => String.fromCharCode(0x41 + (i % 26))).join('');
const MAYBE_LOG = `MAYBE ${LOG.slice(6)}`;

const candidate = (text, { tool = 'Bash', headTail, isError = false, resultChars = text.length } = {}) => ({
  id: 't1', use: { tool, input: {} }, res: { tool_use_id: 't1', text, isError }, resultChars, headTail,
});

describe('short copy of a result keeps its head and tail (OMC_JEV_COMPACT_SHORT_TAIL)', () => {
  it('a Bash candidate with headTail keeps the first 180 and the last 120 characters, then the marker with the first and last counts', () => {
    const copy = shortText(candidate(LOG, { headTail: true }));
    expect(copy).toBe(`${LOG.slice(0, 180)}\n[...]\n${LOG.slice(4880)}\n[result shortened at compaction: kept 300 of 5000 chars, first 180 and last 120]`);
    expect(copy.length).toBe(388);
  });

  it('a Read candidate without an error and without headTail keeps the first 300 characters, as before', () => {
    const copy = shortText(candidate(LOG, { tool: 'Read', headTail: false }));
    expect(copy).toBe(`${LOG.slice(0, 300)}\n[result shortened at compaction: kept 300 of 5000 chars]`);
  });
});

// One compaction through register(on) in the active mode. Jev scores a result 2 when its text starts with MAYBE, 0 otherwise.
async function compactRun(env, messages, { tokens = 30000 } = {}) {
  const store = new Map();
  const e = { ...ENV, ...env };
  const api = [];
  for (const m of messages) {
    const content = m.role === 'assistant'
      ? [{ type: 'text', text: m.text }, ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    if (m.role === 'user' && api[api.length - 1]?.role === 'user') api[api.length - 1].content.push(...content); else api.push({ role: m.role, content });
  }
  const $ = {
    env: { get: async (n) => e[n] },
    settings: { read: async () => undefined },
    fs: {
      read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
      exists: async (p) => store.has(p),
      stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }),
      write: async (p, t) => { store.set(p, t); },
      list: async () => [],
    },
    http: {
      fetch: async (url, init) => {
        const b = JSON.parse(init.body);
        const answers = {};
        for (const name of Object.keys(b.questions)) answers[name] = { type: 'score', score: /MAYBE/.test(b.state.results[name].result) ? 2 : 0, confidence: 0.9 };
        return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers }) };
      },
    },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-short-tail', usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? api : messages), compact: async () => ({}) },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
  const record = [...store.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
  return { out, record };
}

const call = (id, tool, input, text, isError = false) => [
  { role: 'assistant', text: `Step ${id}.`, toolUses: [{ tool_use_id: id, tool, input }] },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text, isError }] },
];
const rowWithResult = (messages, id) => messages.find((m) => (m.toolResults || []).some((r) => r.tool_use_id === id));
const resultText = (messages, id) => rowWithResult(messages, id)?.toolResults.find((r) => r.tool_use_id === id).text;
// The Bash result after a compaction: its text, or the trace that replaced it (a row of text, without the result).
const bashOutcome = (messages) => resultText(messages, 'b1') ?? messages.find((m) => (m.text || '').includes('[compacted] Bash('))?.text;

// The conversation: a first message, the Bash result of MAYBE_LOG, `n` Read results of score 0, and the last messages the compaction keeps.
function conversation(n, bash = MAYBE_LOG, { tool = 'Bash', isError = false } = {}) {
  const m = [{ role: 'user', text: 'Task: run the tests and fix the build.', toolUses: [] }];
  m.push(...call('b1', tool, tool === 'Bash' ? { command: 'npm test' } : { file_path: '/work/build.log' }, bash, isError));
  for (let i = 1; i <= n; i++) m.push(...call(`r${i}`, 'Read', { file_path: `/work/file-${i}.txt` }, `RESULT-${i} ${'x'.repeat(200)}`));
  m.push({ role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return m.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
}

// The targets from 0.10 to 0.30 in steps of 0.01 (OMC_JEV_COMPACT_TARGET); the first run that cuts the Bash result to a short copy, with its target.
async function shortRun(env, messages) {
  for (let k = 10; k <= 30; k++) {
    const target = String(k / 100);
    const run = await compactRun({ ...env, OMC_JEV_COMPACT_TARGET: target }, messages);
    if (run.record?.kept_short === 1) return { ...run, target };
  }
  throw new Error('no target in 0.10-0.30 cut the Bash result to a short copy: the test has no run to check');
}

describe('short copy through the handler (OMC_JEV_COMPACT_SHORT_TAIL)', () => {
  it('the Bash result is cut to the head, the [...] line and the tail; an errored Read result gets the same copy', async () => {
    const bash = await shortRun({}, conversation(30));
    expect(resultText(bash.out.messages, 'b1')).toBe(shortText(candidate(MAYBE_LOG, { headTail: true })));

    const errored = await shortRun({}, conversation(30, MAYBE_LOG, { tool: 'Read', isError: true }));
    expect(resultText(errored.out.messages, 'b1')).toBe(shortText(candidate(MAYBE_LOG, { tool: 'Read', isError: true, headTail: true })));
  });

  it('a second compaction does not shorten a copy again: the Bash result stays identical or becomes a trace', async () => {
    const first = await shortRun({}, conversation(30));
    const copy = resultText(first.out.messages, 'b1');

    const next = [...first.out.messages, ...Array.from({ length: 10 }, (_, i) => call(`n${i}`, 'Read', { file_path: `/work/new-${i}.txt` }, `NEW-${i} ${'y'.repeat(200)}`)).flat()]
      .map((x, k) => Object.freeze({ ...x, handle: `g${k}` }));
    // The same score and the same target as the first compaction.
    const second = await compactRun({ OMC_JEV_COMPACT_TARGET: first.target }, next);
    const again = bashOutcome(second.out.messages);
    expect(again === copy || again.includes('[compacted] Bash(')).toBe(true);
    expect(again).not.toContain('kept 300 of 388 chars');
  });

  it('without the variable the Bash copy keeps only the first 300 characters', async () => {
    const plain = await shortRun({ OMC_JEV_COMPACT_SHORT_TAIL: '' }, conversation(30));
    expect(resultText(plain.out.messages, 'b1')).toBe(`${MAYBE_LOG.slice(0, 300)}\n[result shortened at compaction: kept 300 of 5000 chars]`);
  });
});
