/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs superseded stop-hook rows (OMC_JEV_COMPACT_HOOK_ROWS): a user row without results that opens with
 * `Stop hook feedback:` or `Goal check-in:` is traced when a later row of the conversation holds the same text with every digit run read as `#`.
 * The newest copy stays word for word, Jev is never asked about these rows, and without the variable the compaction is unchanged.
 */

import { describe, expect, it } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';

const row = (text, extra = {}) => ({ role: 'user', text, toolUses: [], ...extra });
const user = (text) => row(text);
const assistant = (text, toolUses = []) => ({ role: 'assistant', text, toolUses });
const result = (id, text) => row('', { toolResults: [{ tool_use_id: id, text, isError: false }] });
const hook = (k) => user(`Stop hook feedback:\n[RALPH LOOP - ITERATION ${k}/100] Work is NOT done. Continue working.\nTask: X`);
const bash = (id) => [assistant(`Running ${id}.`, [{ tool_use_id: id, tool: 'Bash', input: { command: 'npm test' } }]), result(id, 'o'.repeat(3000))];
const OTHER = user('Stop hook feedback:\ninna treść');

// Owner message, five iterations (hook row, Bash call, 3 000-char result), a hook row with other text, and the tail of six rows: hook 6, two Bash
// calls with their results, the assistant's final text.
const conversation = () => [
  user('Please refactor the parser module.'),
  ...[1, 2, 3, 4, 5].flatMap((k) => [hook(k), ...bash(`b${k}`)]),
  OTHER,
  hook(6), ...bash('b6'), ...bash('b7'), assistant('Done.'),
];

// One compaction through register(on) in the active mode; Jev scores every result 0. The bodies of its requests are kept.
async function compactRun(env, messages, { tokens = 30000 } = {}) {
  const store = new Map();
  const bodies = [];
  const e = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u', ...env };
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
    fs: { read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); }, exists: async (p) => store.has(p), stat: async () => ({ kind: 'file', size: 1, mtimeMs: Date.now(), isLink: false }), write: async (p, t) => { store.set(p, t); }, list: async () => [] },
    http: { fetch: async (url, init) => { const b = JSON.parse(init.body); bodies.push(b); return { ok: true, status: 200, headers: {}, text: JSON.stringify({ answers: Object.fromEntries(Object.keys(b.questions).map((q) => [q, { type: 'score', score: 0, confidence: 0.9 }])) }) }; } },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('sleep'); } },
    session: { id: async () => 'sess-hook', usage: async () => ({ context: { tokens, window: 200000 } }), messages: async (o) => (o?.as === 'api' ? api : messages), compact: async () => ({}) },
    ui: { log: () => {}, toast: () => {} },
  };
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const out = await handlers['session.compact']($, Object.freeze({ trigger: 'manual', messages }), async () => ({ messages: [] }));
  const record = [...store.entries()].filter(([p]) => p.includes('compaction-spool')).map(([, t]) => JSON.parse(t)).find((r) => r.event === 'compact');
  return { out, record, bodies };
}

const ENV = { OMC_JEV_COMPACT_HOOK_ROWS: '1', OMC_JEV_COMPACT_TARGET_PERCENT: '20' };
const texts = (messages) => (messages ?? []).map((m) => m.text);

describe('superseded stop-hook rows (OMC_JEV_COMPACT_HOOK_ROWS)', () => {
  it('without the variable the hook rows stay word for word and the record has no hook count', async () => {
    const { out, record } = await compactRun({ OMC_JEV_COMPACT_TARGET_PERCENT: '20' }, conversation());
    expect(record).not.toHaveProperty('hook_rows');
    const after = texts(out.messages);
    for (let k = 1; k <= 6; k++) expect(after).toContain(hook(k).text);
    expect(after).toContain(OTHER.text);
  });

  it('traces the superseded rows, keeps the newest copy, the row with other text and the tail word for word, and asks Jev about none of them', async () => {
    const { out, record, bodies } = await compactRun(ENV, conversation());
    expect(record).toMatchObject({ result: 'jev', hook_rows: 5, secret_skipped: 0 });
    const after = texts(out.messages);
    for (let k = 1; k <= 5; k++) {
      expect(after).not.toContain(hook(k).text);
      expect(after).toContain(`[compacted] superseded stop hook feedback ([RALPH LOOP - ITERATION ${k}/100] Work is NOT done. Continue working.) - ${hook(k).text.length} chars removed`);
    }
    expect(after).toContain(hook(6).text);
    expect(after).toContain(OTHER.text);
    expect(after).toContain('Please refactor the parser module.');
    for (const b of bodies) expect(JSON.stringify(b.state.results)).not.toContain('RALPH LOOP');
  });

  it('a second compaction does not send its trace rows to Jev as the task', async () => {
    const first = await compactRun(ENV, conversation());
    const again = [...first.out.messages, ...[7, 8, 9, 10, 11].flatMap((k) => bash(`c${k}`))];
    const { record, bodies } = await compactRun(ENV, again);
    expect(record).toMatchObject({ result: 'jev' });
    for (const b of bodies) for (const part of b.state.task ?? []) expect(part.startsWith('[compacted] ')).toBe(false);
  });
});
