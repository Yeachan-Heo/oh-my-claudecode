/* global setTimeout, clearTimeout */
/**
 * The request of the second round that asks Jev about a tie group (hooks/jev-compaction.mjs, askTie): its keys, its header, its items and its questions, as the module
 * builds them. The block rules and the levels come from the judgment-point registry; the fields of an item come in the order blockFields sets them.
 * Nothing this request sends varies between runs (no time, id or temporary path), so no field is normalized before the checks.
 * The calls of Jev are a fake `$.http.fetch`; no network.
 */

import { describe, expect, it } from 'vitest';

import { register } from '../../hooks/jev-compaction.mjs';
import { JEV_POINTS } from '../../scripts/lib/jev-points.mjs';

const BLOCK_WORDING = JEV_POINTS.compaction.variants.hook.blocks;
const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u' };
const BLOCKS = { ...ACTIVE_ENV, OMC_JEV_COMPACT_BLOCKS: 'active' };
const SPOOL = '/home/u/.omc/state/jev/compaction-spool/';
// The fields of an item in the order blockFields builds them; a field whose value is undefined is not sent.
const ITEM_FIELDS = ['row', 'kind', 'author', 'text', 'length', 'pasted', 'first_message', 'owner_style', 'age_turns', 'current_turn', 'in_tail', 'has_file', 'repeated', 'part', 'from_task_giver'];

// The level the fake gives a block: the word of its first line.
const LEVEL_WORDS = { ZERO: 0, ONE: 1, TWO: 2, THREE: 3 };
const levelOf = (text) => { const m = /\b(ZERO|ONE|TWO|THREE)\b/.exec(text); return m ? LEVEL_WORDS[m[1]] : 0; };
const reply = (answers) => ({ ok: true, status: 200, headers: {}, text: JSON.stringify({ answers }) });
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

/**
 * A fake `$`: a block gets the level of its word, a result the score 0.6, and the questions about a tie group get no answer (the body is what is checked here).
 */
function fakeDollar({ env, messages, api }) {
  const store = new Map();
  const bodies = [];
  const ties = [];
  const $ = {
    env: { get: async (name) => env[name] },
    settings: { read: async () => undefined },
    fs: {
      read: async (p) => { if (!store.has(p)) throw enoent(); return store.get(p); },
      exists: async (p) => store.has(p),
      stat: async (p) => { if (!store.has(p)) throw enoent(); return { kind: 'file', size: store.get(p).length, mtimeMs: Date.now(), isLink: false }; },
      write: async (p, text) => { store.set(p, text); },
      list: async (p) => [...store.keys()].filter((k) => k.startsWith(p)).map((k) => k.slice(p.length).split('/')[0]),
    },
    http: {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        bodies.push(body);
        if (body.state.items) {
          ties.push(body);
          return reply(Object.fromEntries(Object.keys(body.questions).map((q) => [q, { type: 'none' }])));
        }
        const answers = {};
        for (const q of Object.keys(body.questions)) {
          const score = body.state.blocks ? levelOf(body.state.blocks[q].text) : 0.6;
          answers[q] = { type: 'score', score, confidence: 0.9 };
        }
        return reply(answers);
      },
    },
    clock: { after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; }, sleep: async () => { throw new Error('the module must not use $.clock.sleep'); } },
    session: {
      id: async () => 'sess-blocks',
      usage: async (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } }),
      messages: async (o) => (api && o?.as === 'api' ? api : messages),
      compact: async () => ({}),
    },
    ui: { log: () => {}, toast: () => {} },
  };
  const records = () => [...store.entries()].filter(([p]) => p.startsWith(SPOOL)).map(([, t]) => JSON.parse(t));
  return { $, bodies, ties, records };
}

function apiOf(messages) {
  const api = [];
  for (const m of messages) {
    const content = m.role === 'assistant'
      ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input }))]
      : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
    if (m.role === 'user' && api[api.length - 1]?.role === 'user') api[api.length - 1].content.push(...content); else api.push({ role: m.role, content });
  }
  return api;
}

const RESULT_CHARS = 5000;
const fill = (word, n) => `${word} `.repeat(Math.ceil(n / (word.length + 1))).slice(0, n).trim();
const frozen = (list) => list.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));

/**
 * A task, `steps` steps (an assistant text with a call, and the call's result of RESULT_CHARS characters) and a last request with its answer. `said(i)` is the text of step i; `asks(i)`
 * the owner's message that comes before step i (none when undefined). The same conversation as the second-round cases of jev-compaction-second-round.test.mjs.
 */
function session(steps, { said, asks = () => undefined } = {}) {
  const m = [{ role: 'user', text: 'Task: look at the notes and report.', toolUses: [] }];
  for (let i = 1; i <= steps; i++) {
    const ask = asks(i);
    if (ask) m.push({ role: 'user', text: ask, toolUses: [] }, { role: 'assistant', text: `Answer to the message ${i}.`, toolUses: [] });
    m.push({ role: 'assistant', text: said(i), toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(RESULT_CHARS)}`, isError: false }] });
  }
  m.push({ role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return frozen(m);
}

async function compactRun(env, messages) {
  const fake = fakeDollar({ env, messages, api: apiOf(messages) });
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
  return { ...fake, record: fake.records().find((r) => r.event === 'compact') };
}

const said = (i) => `Step ${i} note (${['ZERO', 'ONE', 'TWO', 'THREE'][i % 4]}) ${fill(`detail${i}`, 900)}`;
// An owner's message with the word of level 2 in front of every eighth step.
const ask = (i) => (i % 8 === 0 ? `Owner request ${i} (TWO) ${fill(`ask${i}`, 900)}` : undefined);
const CASCADE = (percent) => ({ ...BLOCKS, OMC_JEV_COMPACT_TARGET_PERCENT: String(percent) });

describe('second round: the request about a tie group', () => {
  it('asks Jev once about the group, with the block rules and the levels of the registry and one question per item', async () => {
    const run = await compactRun(CASCADE(55), session(40, { said, asks: ask }));
    expect(run.record.f2.ties).toMatchObject({ asked: 1, errors: 0 });
    expect(run.ties.length).toBeGreaterThan(0);
    const body = run.ties[0];
    expect(Object.keys(body)).toEqual(['model', 'state', 'questions']);
    expect(body.state.block_rules).toBe(BLOCK_WORDING.rules);
    expect(Object.keys(body.state.items).length).toBeGreaterThan(1);
    expect(Object.keys(body.questions)).toEqual(Object.keys(body.state.items));
    for (const [name, question] of Object.entries(body.questions)) {
      expect(question.type).toBe('score');
      expect(question.instructions).toContain('f2.goal_tokens');
      expect(question.instructions.endsWith(`The item is \`items.${name}\`.`)).toBe(true);
      expect(question.criteria).toEqual(BLOCK_WORDING.levels.map((what) => ({ what })));
    }
  });

  it('sends the state in the order the module builds it: the task, the header with the goal and the tie flag, the items, the rules', async () => {
    const run = await compactRun(CASCADE(55), session(40, { said, asks: ask }));
    expect(run.ties.length).toBeGreaterThan(0);
    const { state } = run.ties[0];
    expect(Object.keys(state).filter((key) => key !== 'compact_instructions')).toEqual(['task', 'f2', 'items', 'block_rules']);
    expect(Array.isArray(state.task) && state.task.length > 0 && state.task.every((x) => typeof x === 'string')).toBe(true);
    expect(Object.keys(state.f2)).toEqual(['goal_tokens', 'to_remove_tokens', 'tie_group']);
    expect(state.f2).toEqual({ goal_tokens: run.record.f2.goal_tokens, to_remove_tokens: expect.any(Number), tie_group: true });
    expect(state.f2.to_remove_tokens).toBeGreaterThanOrEqual(0);
  });

  it('builds each item from the block it names: the fields in the module order, the whole text of the block, a level of two', async () => {
    const run = await compactRun(CASCADE(55), session(40, { said, asks: ask }));
    expect(run.ties.length).toBeGreaterThan(0);
    for (const item of Object.values(run.ties[0].state.items)) {
      expect(Object.keys(item)).toEqual(ITEM_FIELDS.filter((key) => key in item));
      expect(item.has_file).toBe(true);
      expect(item.part).toBeNull();
      expect(levelOf(item.text)).toBe(2);
      if (item.kind === 'assistant_reply') expect(item.text).toBe(said(Number(/^Step (\d+) note/.exec(item.text)[1])));
      else {
        expect(item.kind).toBe('owner_message');
        expect(item.text).toBe(ask(Number(/^Owner request (\d+)/.exec(item.text)[1])));
      }
    }
  });
});
