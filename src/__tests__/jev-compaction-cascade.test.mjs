/* global setTimeout, clearTimeout */
/**
 * Tests for hooks/jev-compaction.mjs opt-in switches: the token cascade (OMC_JEV_COMPACT_TARGET_PERCENT) and the
 * question that names its result (OMC_JEV_COMPACT_QUESTION_NAME). Without the variables the compaction is unchanged.
 * Units are called through their named exports; the end-to-end cases drive register(on) with a fake `$`, the way the
 * host does. No network: the transport stub answers the scoring request.
 */

import { describe, expect, it } from 'vitest';

import { cascade, cutInTokens, floorPrediction, listTokens, manualPlan, pasteTrace, ratesFrom, register, scoreQuestion, shapeOf } from '../../hooks/jev-compaction.mjs';

import { JEV_POINTS } from '../../scripts/lib/jev-points.mjs';

const QUESTION_INSTRUCTIONS = JEV_POINTS.compaction.variants.hook.main.instructions;
const QUESTION_CRITERIA = JEV_POINTS.compaction.variants.hook.main.criteria;
const ACTIVE_ENV = { OMC_JEV: 'compaction:active', TYPESAFE_API_KEY: 'test-key', HOME: '/home/u' };
const SPOOL = '/home/u/.omc/state/jev/compaction-spool/';

function scoreByMarker(body) {
  const answers = {};
  for (const name of Object.keys(body.questions)) {
    const text = body.state.results[name].result;
    answers[name] = { type: 'score', score: /NEEDED/.test(text) ? 3 : /MAYBE/.test(text) ? 2 : 0, confidence: 0.9 };
  }
  return { answers };
}

// A fake `$` with in-memory files; `requests` collects the bodies of the scoring requests.
function fakeDollar({ env = ACTIVE_ENV, usage } = {}) {
  const store = new Map();
  const requests = [];
  const $ = {
    env: { get: async (name) => env[name] },
    settings: { read: async () => undefined },
    fs: {
      read: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return store.get(p); },
      exists: async (p) => store.has(p),
      stat: async (p) => { if (!store.has(p)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return { kind: 'file', size: store.get(p).length, mtimeMs: Date.now(), isLink: false }; },
      write: async (p, text) => { store.set(p, text); },
      list: async () => [],
    },
    http: {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        requests.push(body);
        return { ok: true, status: 200, headers: {}, text: JSON.stringify(scoreByMarker(body)) };
      },
    },
    clock: {
      after: (ms, fn) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; },
      sleep: async () => { throw new Error('the module must not use $.clock.sleep'); },
    },
    session: {
      id: async () => 'sess-cascade',
      usage: async (opts) => (usage ? usage(opts) : { context: { tokens: 130000, window: 200000 } }),
      messages: async () => [],
      compact: async () => ({}),
    },
    ui: { log: () => {}, toast: () => {} },
  };
  const records = () => [...store.entries()].filter(([p]) => p.startsWith(SPOOL)).map(([, t]) => JSON.parse(t));
  return { $, requests, records };
}

/** A first user message, `n` call/result pairs, a last request and an answer; each result has `chars` characters. */
function conversation(n, chars = 4000) {
  const m = [{ role: 'user', text: 'Task: review the notes and count the lines.', toolUses: [] }];
  for (let i = 1; i <= n; i++) {
    m.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(chars)}`, isError: false }] });
  }
  m.push({ role: 'user', text: 'Good, now sum up the results.', toolUses: [] });
  m.push({ role: 'assistant', text: 'Summary: done.', toolUses: [] });
  return m.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
}

// Runs the compaction through register(on); returns the record, the scoring requests sent and what the host gets back.
async function compactRun(env, { messages = conversation(30), usage, trigger = 'auto' } = {}) {
  const fake = fakeDollar({ env, usage });
  fake.$.session.messages = async () => messages;
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  const next = async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] });
  const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger, messages }), next);
  const [record] = fake.records();
  return { record, requests: fake.requests, out };
}

// The compaction, then the first model request after it (turn.step) with the given usage; returns every record written to the spool.
async function compactThenRequest(env) {
  const fake = fakeDollar({ env });
  const messages = conversation(30);
  fake.$.session.messages = async () => messages;
  const handlers = {};
  register((event, hook) => { handlers[event] = hook; });
  await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages }), async () => ({ messages: [] }));
  // The host's request stream is a generator; this one ends at once with the usage as its return value.
  // eslint-disable-next-line require-yield
  const step = handlers['turn.step'](fake.$, Object.freeze({}), async function* request() {
    return { usage: { input_tokens: 100000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
  });
  for (let r = await step.next(); !r.done; r = await step.next());
  return fake.records();
}

const CUT_FIELDS = ['cut', 'cascade_pass', 'cascade_target_tokens', 'cascade_predicted_tokens', 'cascade_tokens_source'];

/** A candidate as findCandidates leaves it: a bash result of `chars` characters with its trace. */
function item(id, { score = 0, resIdx = 1, chars = 4000, secret = false, textOnly = true, task = false } = {}) {
  const text = `RESULT-${id} ${'x'.repeat(chars)}`;
  return {
    id, resIdx, secret, textOnly, task, score, asked: true,
    use: { tool: 'Bash', input: { command: `cat notes-${id}.txt` } },
    res: { text, isError: false },
    resultChars: text.length,
    trace: `[compacted] Bash(cat notes-${id}.txt) - result of ${text.length} chars removed`,
  };
}

describe('question naming its result (OMC_JEV_COMPACT_QUESTION_NAME)', () => {
  it('is the plain question by default and when the variable is not 1', () => {
    expect(scoreQuestion('r3', false)).toEqual({ type: 'score', instructions: QUESTION_INSTRUCTIONS, criteria: QUESTION_CRITERIA });
  });

  it('names the result key in the question text, compare and criteria as the documented shape', () => {
    const q = scoreQuestion('r3', true);
    expect(q.instructions.question).toContain('`results.r3`');
    expect(q.instructions.compare).toEqual(['`results.r3`', '`task`']);
    expect(q.instructions.focus).toBe('Judge whether further work will use it, not whether it was needed before.');
    expect(q.criteria).toEqual(QUESTION_CRITERIA.map((what) => ({ what })));
  });

  it('sends the named question with the variable set to 1 or active (other values keep the plain question)', async () => {
    for (const value of ['1', 'active']) {
      const on = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_QUESTION_NAME: value });
      expect(on.requests[0].questions.r1.instructions.question).toContain('`results.r1`');
    }
    for (const value of ['off', '0', 'true', 'yes', 'shadow', '']) {
      const off = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_QUESTION_NAME: value });
      expect(off.requests[0].questions.r1).toEqual({ type: 'score', instructions: QUESTION_INSTRUCTIONS, criteria: QUESTION_CRITERIA });
    }
  });
});

describe('token cascade (OMC_JEV_COMPACT_TARGET_PERCENT)', () => {
  it('writes no cut field while the variable is unset (the default path)', async () => {
    const { record } = await compactRun(ACTIVE_ENV);
    expect(record).toBeDefined();
    for (const key of CUT_FIELDS) expect(record).not.toHaveProperty(key);
  });

  it('ignores a value that is not a two-digit share from 20 to 80', async () => {
    for (const value of ['90', '19', '81', 'abc', '5', '050']) {
      const { record } = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: value });
      for (const key of CUT_FIELDS) expect(record).not.toHaveProperty(key);
    }
  });

  it('with a valid share writes the cascade record: target in tokens from the host usage, and the pass reached', async () => {
    const { record } = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20' });
    // The target is 85 % of 20 % of the 200 000 window (at most 75 % of the 167 000 threshold, which is the larger here), so 34 000.
    expect(record).toMatchObject({ cut: 'cascade', cascade_tokens_source: 'usage', cascade_target_tokens: 34000 });
    expect(['forced', 'short_or_trace', 'trace_all', 'drop']).toContain(record.cascade_pass);
    expect(record.cascade_predicted_tokens).toBeLessThan(130000);
  });

  it('forced results (a secret path or a non-text result) go to the trace first, before any score is used', () => {
    // Target 80 % of 6 000 tokens = 4 800; the two forced results trace (about 3 500 tokens removed) and that reaches it.
    const cands = [item('a', { secret: true, score: 3 }), item('b', { textOnly: false, score: 3 }), item('c', { score: 3 })];
    const plan = cascade(cands, 6000, 4800);
    expect(plan.pass).toBe('forced');
    expect(cands.map((c) => c.keep)).toEqual(['trace', 'trace', 'full']);
  });

  it('the short_or_trace pass traces the results scored under 0.5 first, then shortens the rest, and stops at the target', () => {
    // Two results scored 0 and one scored 2/3: the target is one result's worth below the three whole.
    const cands = [item('low1', { score: 0, resIdx: 1 }), item('low2', { score: 0, resIdx: 3 }), item('mid', { score: 2 / 3, resIdx: 5 })];
    const plan = cascade(cands, 3 * 1900, 3762);
    expect(plan.pass).toBe('short_or_trace');
    expect(cands[0].keep).toBe('trace');
    expect(plan.predicted).toBeLessThanOrEqual(plan.target);
  });

  it('stops as soon as the prediction reaches the target: the rest stays whole', () => {
    const cands = [item('a', { score: 0, resIdx: 1 }), item('b', { score: 0, resIdx: 2 }), item('c', { score: 0, resIdx: 3 })];
    const plan = cascade(cands, 3 * 1900, 3989);
    expect(plan.pass).toBe('short_or_trace');
    expect(cands.map((c) => c.keep)).toEqual(['trace', 'full', 'full']);
  });

  it('the trace_all pass traces every remaining result, the drop pass removes the traced ones with their calls when the target is still out of reach; a pinned task call stays whole', () => {
    // The pinned call (4 000 characters, about 1 800 tokens) is never cut, so the target is out of reach after the short_or_trace pass and the cascade
    // goes on to the trace_all pass, which traces the one free result; the prediction stays above the target, so the drop pass removes that trace with its call.
    const cands = [item('plan', { task: true, resIdx: 1 }), item('a', { score: 3, resIdx: 2 })];
    const plan = cascade(cands, 3700, 740);
    expect(plan.pass).toBe('drop');
    expect(cands.map((c) => c.keep)).toEqual(['full', 'drop']);
    expect(plan.predicted).toBeGreaterThan(plan.target);
  });

  it('the drop pass removes a traced result with its call only once the passes before did not reach the target, least needed first', () => {
    // Two free results of 3 000 characters (about 1 370 tokens whole each). With 3 360 tokens before and a 20 % target (672 tokens), the trace_all pass
    // traces both and predicts about 690 tokens, just above the target; the drop pass then drops the lower score (y) with its trace, which
    // reaches the target (about 652), so x stays a trace. The window holds for 3 340 to 3 380 tokens.
    const cands = [item('x', { score: 2, resIdx: 1, chars: 3000 }), item('y', { score: 1, resIdx: 2, chars: 3000 })];
    const plan = cascade(cands, 3360, 672);
    expect(plan.pass).toBe('drop');
    expect(plan.predicted).toBeLessThanOrEqual(plan.target);
    expect(cands.map((c) => [c.id, c.keep])).toEqual([['x', 'trace'], ['y', 'drop']]);
  });

  it('prices a result turned into a trace at the trace rate of the trace alone, with no newline added to its length', () => {
    // Ten results scored 0, no target to reach: the manual plan traces them all, so the prediction is the tokens before less ten times (whole minus trace).
    const cands = Array.from({ length: 10 }, (_, k) => item(`r${k}`, { score: 0, resIdx: k + 1 }));
    const whole = 0.5513 * ('Bash'.length + JSON.stringify(cands[0].use.input).length) + 0.4502 * cands[0].res.text.length;
    const trace = 0.58 * cands[0].trace.length;
    expect(manualPlan(cands, 20000).predicted).toBe(Math.round(20000 - 10 * (whole - trace)));
  });

  it('floorPrediction counts the removable results and leaves the pinned ones in the floor', () => {
    expect(floorPrediction([item('plan', { task: true, resIdx: 1 })], 3700)).toBe(3700);
    expect(floorPrediction([item('a', { score: 3, resIdx: 2 })], 3700)).toBeLessThan(3700);
  });

  it('the full cost of a result counts its image blocks at RATE_IMAGE (also a configured one): the floor and every cascade step take them off, a short copy is text only', () => {
    const base = item('img', { textOnly: false, chars: 0 });
    const none = { ...base, res: { text: '', isError: false } };
    const two = { ...base, res: { text: '', isError: false, result: [{ type: 'image' }, { type: 'image' }] } };
    const nested = { ...base, res: { text: '', isError: false, result: { content: [{ type: 'image' }, { type: 'text', text: 'x' }, { type: 'image' }] } } };
    expect(floorPrediction([none], 10000) - floorPrediction([two], 10000)).toBeCloseTo(2 * 2348, 6);
    expect(floorPrediction([none], 10000) - floorPrediction([nested], 10000)).toBeCloseTo(2 * 2348, 6);
    const rates = ratesFrom('{"RATE_IMAGE":100}');
    expect(floorPrediction([none], 10000, rates) - floorPrediction([two], 10000, rates)).toBeCloseTo(200, 6);
    // The forced pass (a result that cannot be sent goes to its trace) and the drop pass count them too.
    expect(cascade([none], 10000, 1).predicted - cascade([two], 10000, 1).predicted).toBe(2 * 2348);
    expect(manualPlan([none], 10000).predicted - manualPlan([two], 10000).predicted).toBe(2 * 2348);
  });

  it('the cascade is not run without the variable: allocate keeps its own keep decisions', async () => {
    const { record } = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' });
    expect(record).not.toHaveProperty('cut');
    expect(record).toHaveProperty('tokens_before');
  });
});

describe('drop pass, the floor, host handoff and the after record (token cascade)', () => {
  const TARGET_20 = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20' };
  const HANDOFF_20 = { ...TARGET_20, OMC_JEV_COMPACT_HOST_HANDOFF: '1' };

  it('the token accounting and the plan agree for every keep decision, a dropped result (call and result gone) included', async () => {
    const { record } = await compactRun({ ...TARGET_20, OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' }, { trigger: 'manual' });
    expect(record).toMatchObject({ cut: 'cascade', cascade_pass: 'drop', result: 'jev', tokens_source: 'usage' });
    expect(record.cascade_dropped).toBeGreaterThan(0);
    // The record says no more tokens are left than the plan predicts, and no fewer: a dropped result counts as zero retained tokens.
    expect(Math.abs(record.tokens_after - record.tokens_after_pred)).toBeLessThanOrEqual(1);
  });

  it('screenshots count: a session of 60 image results and 20 text results at 190 000 tokens has a floor lower by the image tokens and does not go to the host summary', async () => {
    const m = [{ role: 'user', text: 'Task: look at the screens and the notes.', toolUses: [] }];
    for (let i = 1; i <= 80; i++) {
      const image = i % 8 !== 0 && i % 8 !== 4;
      m.push({ role: 'assistant', text: `Step ${i}.`, toolUses: [{ tool_use_id: `t${i}`, tool: image ? 'Screenshot' : 'Bash', input: image ? { screen: i } : { command: `cat notes-${i}.txt` } }] });
      m.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `t${i}`, text: image ? '' : `RESULT-${i} ${'x'.repeat(4000)}`, ...(image ? { result: [{ type: 'image', source: { type: 'base64', data: 'AAAA' } }] } : {}), isError: false }] });
    }
    m.push({ role: 'user', text: 'Good, now sum up the results.', toolUses: [] }, { role: 'assistant', text: 'Summary: done.', toolUses: [] });
    const messages = m.map((x, k) => Object.freeze({ ...x, handle: `h${k}` }));
    const usage = async (o) => ({ context: { tokens: 190000, window: 200000, ...(o?.breakdown ? { breakdown: { rawMaxTokens: 200000, autoCompactThreshold: 167000 } } : {}) } });
    const { record } = await compactRun(TARGET_20, { messages, usage });
    // The threshold less 20 % of the window is 127 000: the text results alone leave the floor above it, the images take it far below.
    expect(record.non_text).toBeGreaterThan(50);
    expect(record.result).toBe('jev');
    expect(record.floor_pred).toBeLessThanOrEqual(190000 - record.non_text * 2348);
  });

  it('the drop pass removes results with their calls, and the rebuilt list keeps every call paired with its result', async () => {
    const { record, out } = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20' });
    expect(record).toMatchObject({ cut: 'cascade', cascade_pass: 'drop', result: 'jev' });
    expect(record.cascade_dropped).toBeGreaterThan(0);
    const calls = out.messages.flatMap((m) => (m.toolUses || []).map((u) => u.tool_use_id)).sort();
    const results = out.messages.flatMap((m) => (m.toolResults || []).map((r) => r.tool_use_id)).sort();
    expect(calls).toEqual(results);
    expect(JSON.stringify(out.messages)).not.toContain('RESULT-1 ');
  });

  it('the floor above the threshold less FLOOR_MARGIN of the window sends the compaction to the host summary before Jev is asked', async () => {
    // Two results of 1 000 characters among the first messages (the last KEEP_LAST rows stay): the floor (every removable result gone) stays
    // near the 130 000 tokens of the usage, above 127 000 (threshold 167 000 less 40 000).
    const { record, requests } = await compactRun(TARGET_20, { messages: conversation(4, 1000) });
    expect(record).toMatchObject({ result: 'fallback', reason: 'floor_above_threshold' });
    expect(record.floor_pred).toBeGreaterThan(127000);
    expect(requests).toHaveLength(0);
  });

  it('without a known window the cascade falls back to the host summary', async () => {
    const { record } = await compactRun(TARGET_20, { usage: () => ({}) });
    expect(record).toMatchObject({ result: 'fallback', reason: 'no_window' });
  });

  it('a cut under HOST_MIN_CUT of the tokens goes to the host summary only with the handoff switch', async () => {
    // An automatic compaction starts at the threshold (167 000 tokens). The target (106 462) is out of reach: the 25 results give back about 44 000
    // tokens when every one is gone, a cut of about 26 %, under HOST_MIN_CUT. The floor stays under 127 000 (167 000 less 33 400).
    const messages = conversation(25, 4000);
    const off = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '80' }, { messages });
    expect(off.record.result).toBe('jev');
    const on = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '80', OMC_JEV_COMPACT_HOST_HANDOFF: '1' }, { messages });
    expect(on.record).toMatchObject({ result: 'fallback', reason: 'cut_below_host_min' });
  });

  it('the host gets the messages only without the handoff switch, and the tokens before and after with it', async () => {
    const off = await compactRun(TARGET_20);
    expect(Object.keys(off.out).sort()).toEqual(['messages']);
    const on = await compactRun(HANDOFF_20);
    expect(on.out).toMatchObject({ tokensBefore: 167000, tokensAfter: on.record.tokens_after_pred });
    expect(on.out.tokensAfter).toBeLessThan(on.out.tokensBefore);
    const active = await compactRun({ ...TARGET_20, OMC_JEV_COMPACT_HOST_HANDOFF: 'active' });
    expect(active.out).toMatchObject({ tokensBefore: 167000 });
    const shadow = await compactRun({ ...TARGET_20, OMC_JEV_COMPACT_HOST_HANDOFF: 'shadow' });
    expect(Object.keys(shadow.out).sort()).toEqual(['messages']);
  });

  it('the after record carries the prediction and its error only with the cascade', async () => {
    const withCascade = await compactThenRequest(TARGET_20);
    const compact = withCascade.find((r) => r.event === 'compact');
    const after = withCascade.find((r) => r.event === 'after');
    expect(after).toMatchObject({ tokens_after_real: 100000, tokens_after_pred: compact.tokens_after_pred });
    expect(after.error_pct).toBe(Math.round(((compact.tokens_after_pred - 100000) / 100000) * 1000) / 10);
    const plain = await compactThenRequest(ACTIVE_ENV);
    const plainAfter = plain.find((r) => r.event === 'after');
    expect(plainAfter).toBeDefined();
    expect(plainAfter).not.toHaveProperty('tokens_after_pred');
    expect(plainAfter).not.toHaveProperty('error_pct');
  });
});

describe('predictions never go below zero (rates and the host usage may disagree)', () => {
  // The host's count is smaller than what the rates say the removable results cost, or a rate override makes them dear.
  const cands = () => Array.from({ length: 10 }, (_, k) => item(`r${k}`, { score: 0, resIdx: k + 1 }));

  it('the cascade, the manual plan and the floor stop at zero tokens after', () => {
    for (const target of [0, 500]) expect(cascade(cands(), 1000, target).predicted, `target ${target}`).toBe(0);
    expect(manualPlan(cands(), 1000).predicted).toBe(0);
    // Above zero nothing changes.
    expect(cascade(cands(), 20000, 18000).predicted).toBeGreaterThan(0);
    expect(manualPlan(cands(), 20000).predicted).toBeGreaterThan(0);
  });

  it('the record of a compaction with a dear RATE_OUT holds no negative token count, and the floor check still sees the unclamped floor', async () => {
    const env = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1', OMC_JEV_COMPACT_RATES: '{"RATE_OUT":100}' };
    const { record } = await compactRun(env);
    expect(record).toMatchObject({ result: 'jev', cut: 'cascade' });
    for (const key of ['tokens_before', 'tokens_after', 'tokens_after_pred', 'cascade_predicted_tokens', 'floor_pred']) expect(record[key], key).toBeGreaterThanOrEqual(0);
    expect(record.floor_pred).toBe(0);
    expect(record.tokens_after).toBe(0);
    expect(record.cascade_predicted_tokens).toBe(0);
  });

  it('at the default rates the same compaction gives the numbers it gave', async () => {
    const { record } = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' });
    expect(record.floor_pred).toBeGreaterThan(0);
    expect(record.tokens_after).toBeGreaterThan(0);
    const manual = await compactRun({ ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20', OMC_JEV_COMPACT_TOKEN_ACCOUNTING: '1' }, { trigger: 'manual' });
    expect(Math.abs(manual.record.tokens_after - manual.record.tokens_after_pred)).toBeLessThanOrEqual(1);
  });
});

describe('manual plan below the usual target (migrated rule: scores decide, no cascade)', () => {
  it('traces the forced results and the free results Jev scored under 0.5; a pinned call and the rest stay whole', () => {
    const cands = [
      item('a', { score: 0, resIdx: 1 }),
      item('b', { score: 3, resIdx: 2 }),
      item('s', { score: 3, resIdx: 3, secret: true }),
      item('plan', { task: true, score: 0, resIdx: 4 }),
    ];
    const plan = manualPlan(cands, 10000);
    expect(plan.pass).toBe('manual');
    expect(cands.map((c) => c.keep)).toEqual(['trace', 'full', 'trace', 'full']);
    expect(plan.predicted).toBeLessThan(10000);
  });

  it('an unrated result (score at the threshold) is not cut by the manual plan', () => {
    const cands = [item('u', { score: 0.5, resIdx: 1 })];
    manualPlan(cands, 10000);
    expect(cands[0].keep).toBe('full');
  });
});

describe('manual compaction against the rule target (migrated rule: scores first, the owner ceiling lowers the target)', () => {
  const MANUAL_20 = { ...ACTIVE_ENV, OMC_JEV_COMPACT_TARGET_PERCENT: '20' };
  // 200 000 window: usual target 40 000, rule target 34 000 (85 %); the threshold is 167 000, so 30 000 tokens is manual.
  const usage30k = () => ({ context: { tokens: 30000, window: 200000 } });

  it('a manual compaction at or below the rule target is decided by the scores: the target is 34 000 tokens', async () => {
    const { record } = await compactRun(MANUAL_20, { messages: conversation(4, 4000), usage: usage30k, trigger: 'manual' });
    expect(record).toMatchObject({ result: 'jev', cut: 'manual_scores', cascade_pass: 'manual', cascade_target_tokens: 34000, cascade_tokens_source: 'usage' });
  });

  it('the configured window ceiling (OMC_JEV_COMPACT_MAX_WINDOW_TOKENS) lowers the rule target; the scores then go on to the cascade', async () => {
    const { record } = await compactRun({ ...MANUAL_20, OMC_JEV_COMPACT_MAX_WINDOW_TOKENS: '20000' }, { messages: conversation(4, 4000), usage: usage30k, trigger: 'manual' });
    expect(record).toMatchObject({ cut: 'cascade', cascade_target_tokens: Math.floor(20000 / 1.012) });
  });
});

describe('own threshold skip (OMC_JEV_COMPACT_OWN_THRESHOLD)', () => {
  const OWN = { ...ACTIVE_ENV, OMC_JEV_COMPACT_AT_PERCENT: '60', OMC_JEV_COMPACT_TARGET_PERCENT: '80' };
  const turn = (handlers, fake) => handlers['turn.complete'](fake.$, { isAborted: false }, async () => 'ok');

  // The own threshold asks the host to compact; the fake host runs the module's compaction with the trigger `plugin`, as the host does.
  async function ownRun(env, { messages = conversation(30, 4000), repeat = 1, usage } = {}) {
    const fake = fakeDollar({ env, usage });
    fake.$.session.messages = async () => messages;
    const handlers = {};
    register((event, hook) => { handlers[event] = hook; });
    const answers = [];
    fake.$.session.compact = async () => {
      const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'plugin', messages }), async () => ({ messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] }));
      answers.push(out);
      return out;
    };
    for (let k = 0; k < repeat; k++) await turn(handlers, fake);
    return { answers, records: fake.records(), fake };
  }

  it('without the variable the own request is compacted as before', async () => {
    const { answers, records } = await ownRun(OWN);
    expect(answers).toHaveLength(1);
    expect(answers[0]).toHaveProperty('messages');
    expect(answers[0]).not.toHaveProperty('skip');
    expect(records.find((r) => r.event === 'compact')).toMatchObject({ trigger: 'plugin', result: 'jev' });
  });

  it('a cut of the own request under HOST_MIN_CUT is answered with a skip and recorded as rejected', async () => {
    const { answers, records } = await ownRun({ ...OWN, OMC_JEV_COMPACT_OWN_THRESHOLD: '1' });
    expect(answers).toHaveLength(1);
    expect(typeof answers[0].skip).toBe('string');
    expect(answers[0].skip.startsWith('jev-compaction:')).toBe(true);
    expect(answers[0]).not.toHaveProperty('messages');
    expect(records.find((r) => r.event === 'compact')).toMatchObject({ result: 'fallback', reason: 'cut_below_host_min_skipped' });
    expect(records.find((r) => r.event === 'own_threshold')).toMatchObject({ result: 'rejected', reason: 'cut_below_host_min' });
  });

  it('after a skip the own threshold waits for OWN_MIN_GAIN of the window of growth from the skipped request, not only from the threshold', async () => {
    // The skipped request read 130 000 tokens of a 200 000 window. At 145 000 the growth from the threshold (120 000) is 25 000, enough for the
    // growth gate, but the growth from the skipped request is 15 000, under 10 % of the window; at 155 000 it is 25 000.
    let tokens = 130000;
    const usage = () => ({ context: { tokens, window: 200000 } });
    const env = { ...OWN, OMC_JEV_COMPACT_OWN_THRESHOLD: 'active' };
    const fake = fakeDollar({ env, usage });
    const messages = conversation(30, 4000);
    fake.$.session.messages = async () => messages;
    const handlers = {};
    register((event, hook) => { handlers[event] = hook; });
    let asks = 0;
    fake.$.session.compact = async () => {
      asks++;
      return handlers['session.compact'](fake.$, Object.freeze({ trigger: 'plugin', messages }), async () => ({ messages: [] }));
    };
    await turn(handlers, fake);
    expect(asks).toBe(1);
    for (let k = 0; k < 7; k++) await turn(handlers, fake);
    tokens = 145000;
    for (let k = 0; k < 7; k++) await turn(handlers, fake);
    expect(asks).toBe(1);
    tokens = 155000;
    await turn(handlers, fake);
    expect(asks).toBe(2);
  });

  it('without the token cascade the switch changes nothing: the preflight keeps no floor veto and the own request is compacted as without it', async () => {
    // 30 results of 3 300 characters cut about 45 000 tokens of 165 000, under the 30 % the floor veto asks for; no skip can follow without the cascade.
    const bare = { ...OWN };
    delete bare.OMC_JEV_COMPACT_TARGET_PERCENT;
    const usage = () => ({ context: { tokens: 165000, window: 200000 } });
    const messages = conversation(30, 3300);
    const off = await ownRun(bare, { messages, usage });
    expect(off.answers).toHaveLength(1);
    const on = await ownRun({ ...bare, OMC_JEV_COMPACT_OWN_THRESHOLD: '1' }, { messages, usage });
    expect(on.answers).toHaveLength(1);
    expect(on.answers[0]).toHaveProperty('messages');
    expect(on.answers[0]).not.toHaveProperty('skip');
    // With the cascade the same session is vetoed before any request.
    const cascade = await ownRun({ ...OWN, OMC_JEV_COMPACT_OWN_THRESHOLD: '1' }, { messages, usage });
    expect(cascade.answers).toHaveLength(0);
  });

  it('a compaction of another trigger is not skipped by the switch', async () => {
    const env = { ...OWN, OMC_JEV_COMPACT_OWN_THRESHOLD: '1' };
    const fake = fakeDollar({ env });
    const messages = conversation(30, 4000);
    fake.$.session.messages = async () => messages;
    const handlers = {};
    register((event, hook) => { handlers[event] = hook; });
    const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'plugin', messages }), async () => ({ messages: [] }));
    expect(out).toHaveProperty('messages');
    expect(out).not.toHaveProperty('skip');
  });
});

describe('the blocks and messages of the list in the predictions (shapeOf)', () => {
  // A message of n blocks costs n * 45.4 - 40.5 tokens at the default rates (RATE_BLOCK and the negative constant of a message), and nothing when it holds no block.
  const msg = (n) => (n > 0 ? n * 45.4 - 40.5 : 0);
  /** A first user row, `batches` of parallel calls (a row of `size` calls without text, the row of their results and the answer after them), and a last request with its answer. */
  function parallel(batches, size, { chars = 4000 } = {}) {
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }];
    const group = [-1];
    for (let b = 0; b < batches; b++) {
      const ids = Array.from({ length: size }, (_, k) => `b${b}-${k}`);
      rows.push({ role: 'assistant', text: '', toolUses: ids.map((id) => ({ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } })) });
      group.push(2 * b);
      rows.push({ role: 'user', text: '', toolUses: [], toolResults: ids.map((id) => ({ tool_use_id: id, text: `RESULT-${id} ${'x'.repeat(chars)}`, isError: false })) });
      group.push(-1);
      rows.push({ role: 'assistant', text: `Batch ${b} read.`, toolUses: [] });
      group.push(2 * b + 1);
    }
    rows.push({ role: 'user', text: 'Sum up.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] });
    group.push(-1, 2 * batches);
    const candidates = [];
    rows.forEach((m, i) => (m.toolResults || []).forEach((r, k) => candidates.push({ ...item(`${i}-${k}`, { score: 0, resIdx: i, chars }), id: r.tool_use_id, useIdx: i - 1 })));
    return { rows, group, candidates, shape: shapeOf(rows, candidates, { group, keepFrom: rows.length }) };
  }

  it('the traces of the calls of one message come into one text block and the message of their results is gone: each call and each result takes its block', () => {
    const { candidates, shape } = parallel(1, 25);
    // Before: 25 calls in one message, 25 results in one. After the traces: one text block, no message of results.
    expect(shape.shed(candidates, 'trace')).toBeCloseTo(msg(25) - msg(1) + msg(25), 6);
    // After the drop: both messages are gone.
    expect(shape.shed(candidates, 'drop')).toBeCloseTo(2 * msg(25), 6);
    // A short copy keeps the call and the result in their blocks; nothing is decided: nothing is taken off.
    expect(shape.shed(candidates, 'short')).toBeCloseTo(0, 6);
    expect(shape.shed([], 'trace')).toBeCloseTo(0, 6);
  });

  it('a result decided again counts as decided last: a trace that is dropped later is a drop, and a trace taken back leaves nothing', () => {
    const { candidates, shape } = parallel(1, 25);
    const stepped = shape.tracker();
    for (const c of candidates) stepped.set(c, 'trace');
    expect(stepped.removed()).toBeCloseTo(shape.shed(candidates, 'trace'), 6);
    for (const c of candidates) stepped.set(c, 'drop');
    expect(stepped.removed()).toBeCloseTo(shape.shed(candidates, 'drop'), 6);
    for (const c of candidates) stepped.set(c, 'full');
    expect(stepped.removed()).toBeCloseTo(0, 6);
  });

  it('a message that keeps a block keeps its constant: ten results of twenty-five traced take ten blocks of the results and nine of the calls (the first trace is the text block)', () => {
    const { candidates, shape } = parallel(1, 25);
    expect(shape.shed(candidates.slice(0, 10), 'trace')).toBeCloseTo(msg(25) - msg(15) + (msg(25) - msg(16)), 6);
  });

  it('a result and its call in a message of their own take the call block (the text of the step stays) and the whole message of the result', () => {
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }, { role: 'assistant', text: 'Step 1.', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: { command: 'cat a' } }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'a', text: 'out', isError: false }] }, { role: 'user', text: 'Last.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];
    const group = [-1, 0, -1, -1, 1];
    const candidates = [{ ...item('a', { resIdx: 2 }), useIdx: 1 }];
    const shape = shapeOf(rows, candidates, { group, keepFrom: rows.length });
    // The user row of the result and the user row after it are one message of the host: the result row's block comes off it, the message stays. The words of the row
    // after it ('Last.') cost RATE_OWN a character instead of RATE_NOTE once no result stands beside them.
    const { RATE_NOTE, RATE_OWN } = ratesFrom(undefined);
    const alone = (RATE_NOTE - RATE_OWN) * 'Last.'.length;
    expect(shape.shed(candidates, 'trace')).toBeCloseTo(msg(2) - msg(2 - 1) + (msg(2) - msg(1)) + alone, 6);
    expect(shape.shed(candidates, 'drop')).toBeCloseTo((msg(2) - msg(1)) + (msg(2) - msg(1)) + alone, 6);
  });

  // The calls of an assistant message that are all dropped leave no block in it, the host drops the message, and the user rows on both sides of it are one message of the
  // list: they cost one message, and the words that stay in the later row still stand beside the results of the earlier one, so they stay at the rate of a text beside a
  // result and the discount of the words alone does not come.
  describe('user rows that the drop of the calls between them leaves side by side', () => {
    const { RATE_NOTE, RATE_OWN } = ratesFrom(undefined);
    const WORDS = 'Typed during the tool turn: '.padEnd(5000, 'w');
    const alone = (RATE_NOTE - RATE_OWN) * WORDS.length;
    // A task row, then `specs` (a call and the row of its result; the words in the row of the result when `words`; a task call, whose result is never cut, when `task`), and an
    // answer. `said` is the assistant's text of a step.
    function steps(specs, { said = () => '' } = {}) {
      const rows = [{ role: 'user', text: 'Task.', toolUses: [] }];
      const group = [-1];
      const candidates = [];
      specs.forEach(({ id, task = false, words = false }, k) => {
        rows.push({ role: 'assistant', text: said(id), toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } }] });
        group.push(k);
        rows.push({ role: 'user', text: words ? WORDS : '', toolUses: [], toolResults: [{ tool_use_id: id, text: `RESULT-${id} ${'x'.repeat(4000)}`, isError: false }] });
        group.push(-1);
        candidates.push({ ...item(id, { score: 0, resIdx: rows.length - 1, task }), useIdx: rows.length - 2 });
      });
      rows.push({ role: 'assistant', text: 'Done.', toolUses: [] });
      group.push(specs.length);
      return { rows, group, candidates, shape: shapeOf(rows, candidates, { group, keepFrom: rows.length }) };
    }
    const byId = (candidates, id) => candidates.find((c) => c.id === id);
    // The list as the API holds it: a row of the user is a message, a text beside a result after it (apiOf of the other test files).
    const listOf = (rows, rates) => listTokens(rows.map((m) => ({
      role: m.role,
      content: m.role === 'assistant'
        ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input })), ...(!m.text && !m.toolUses.length ? [{ type: 'thinking', thinking: 'Considering the next step.' }] : [])]
        : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])],
    })), rates);
    const resultRow = (id) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: `RESULT-${id} ${'x'.repeat(4000)}`, isError: false }] });
    const callRow = (id) => ({ role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } }] });
    const task = { role: 'user', text: 'Task.', toolUses: [] };
    const done = { role: 'assistant', text: 'Done.', toolUses: [] };

    it('the result of the dropped call goes and the earlier result stays: the two rows are one message, the words stay beside that result and nothing is given back for them', () => {
      const { rows, candidates, shape } = steps([{ id: 'p', task: true }, { id: 'd', words: true }]);
      // Before: the message of the call d (1 block), the result of p (1) and the result of d with the words (2). After: the result of p and the words in one message (2 blocks).
      expect(shape.shed([byId(candidates, 'd')], 'drop')).toBeCloseTo(msg(1) + msg(1) + msg(2) - msg(2), 6);
      // The list that is left: the result of p and the words, one message of the host.
      const after = [task, callRow('p'), { role: 'user', text: WORDS, toolUses: [], toolResults: resultRow('p').toolResults }, done];
      expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(listOf(after), 4);
    });

    it('with a low block rate the floor of the joined message is on its text and its blocks together, as in the list that is left', () => {
      for (const raw of ['{"RATE_BLOCK":1}', '{"RATE_BLOCK":20}', '{"RATE_BLOCK":40}']) {
        const rates = ratesFrom(raw);
        const { rows, group, candidates } = steps([{ id: 'p', task: true }, { id: 'd', words: true }]);
        const shape = shapeOf(rows, candidates, { group, keepFrom: rows.length, rates });
        const after = [task, callRow('p'), { role: 'user', text: WORDS, toolUses: [], toolResults: resultRow('p').toolResults }, done];
        expect(floorPrediction(candidates, listOf(rows, rates), rates, shape), raw).toBeCloseTo(listOf(after, rates), 4);
      }
    });

    it('the earlier result goes too: no result stands in the one message, and the words are given back their discount', () => {
      const { rows, candidates, shape } = steps([{ id: 'p' }, { id: 'd', words: true }]);
      // Both calls and both results go: the task row and the words are one message (2 blocks) of the words alone, at RATE_OWN, in place of four messages (1 block each
      // but the last, 2).
      expect(shape.shed(candidates, 'drop')).toBeCloseTo(4 * msg(1) + msg(2) - msg(2) + alone, 6);
      const after = [{ role: 'user', content: [{ type: 'text', text: 'Task.' }, { type: 'text', text: WORDS }] }, { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }];
      expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(listTokens(after), 4);
    });

    it('a call that leaves its text in the message keeps the message: the rows are not joined and the words are given back their discount as before', () => {
      const { rows, candidates, shape } = steps([{ id: 'p', task: true }, { id: 'd', words: true }], { said: (id) => (id === 'd' ? 'Reading the notes.' : '') });
      // The message of the call d keeps its text block (2 blocks before, 1 after); the words stand in a message of their own once the result of d is gone.
      expect(shape.shed([byId(candidates, 'd')], 'drop')).toBeCloseTo((msg(2) - msg(1)) + (msg(2) - msg(1)) + alone, 6);
      const after = [task, callRow('p'), resultRow('p'), { role: 'assistant', text: 'Reading the notes.', toolUses: [] }, { role: 'user', text: WORDS, toolUses: [] }, done];
      expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(listOf(after), 4);
    });

    it('two dropped calls in a row join three user rows into one message', () => {
      const { rows, candidates, shape } = steps([{ id: 'p', task: true }, { id: 'a' }, { id: 'd', words: true }]);
      const free = ['a', 'd'].map((id) => byId(candidates, id));
      // Before: the messages of the calls a and d (1 block each), the results of p (1), of a (1) and of d with the words (2). After: the result of p and the words (2 blocks).
      expect(shape.shed(free, 'drop')).toBeCloseTo(4 * msg(1) + msg(2) - msg(2), 6);
      const after = [task, callRow('p'), { role: 'user', text: WORDS, toolUses: [], toolResults: resultRow('p').toolResults }, done];
      expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(listOf(after), 4);
    });

    it('an assistant message of thinking alone is gone before anything is decided, and the user rows around it are one message', () => {
      const rows = [task, { role: 'assistant', text: '', toolUses: [] }, { role: 'user', text: 'Next.', toolUses: [] }, done];
      const shape = shapeOf(rows, [], { group: [-1, 0, -1, 1], keepFrom: rows.length });
      // Before: the task (1 block), the thinking (1) and the words (1); after: the task and the words in one message (2 blocks).
      expect(shape.tracker().removed()).toBeCloseTo(msg(1) + msg(1) + msg(1) - msg(2), 6);
    });

    it('the order of the decisions does not matter, and a decision taken back leaves what it found', () => {
      const { candidates, shape } = steps([{ id: 'p' }, { id: 'd', words: true }]);
      const [p, d] = candidates;
      const once = shape.shed([p, d], 'drop');
      const run = (...moves) => { const t = shape.tracker(); for (const [c, keep] of moves) t.set(c, keep); return t.removed(); };
      // The earlier result is removed after the join, before it, through a trace first, and the join is taken back.
      expect(run([d, 'drop'], [p, 'drop'])).toBeCloseTo(once, 6);
      expect(run([p, 'drop'], [d, 'drop'])).toBeCloseTo(once, 6);
      expect(run([d, 'trace'], [p, 'trace'], [d, 'drop'], [p, 'drop'])).toBeCloseTo(once, 6);
      expect(run([p, 'trace'], [d, 'trace'], [p, 'drop'], [d, 'drop'])).toBeCloseTo(once, 6);
      expect(run([d, 'drop'], [p, 'drop'], [d, 'full'])).toBeCloseTo(run([p, 'drop']), 6);
      expect(run([d, 'drop'], [p, 'drop'], [d, 'full'], [p, 'full'])).toBeCloseTo(0, 6);
      const pinned = steps([{ id: 'p', task: true }, { id: 'd', words: true }]);
      const dd = byId(pinned.candidates, 'd');
      const traced = pinned.shape.tracker();
      traced.set(dd, 'trace');
      traced.set(dd, 'drop');
      expect(traced.removed()).toBeCloseTo(pinned.shape.shed([dd], 'drop'), 6);
      traced.set(dd, 'trace');
      traced.set(dd, 'full');
      expect(traced.removed()).toBeCloseTo(0, 6);
    });

    // A row of thinking alone (no text, no call) is gone from the start, and the user rows on both sides of it are one message of the host. The words of a row that held no
    // result stood at the rate of the words of the user (0.287 a character) in a message of their own; in a message that keeps a result they stand beside it, at the rate of a
    // text beside a result (0.363), so the list that is left holds them for more than the list before did, and what the cut gives back is that much less.
    describe('the words of a row that held no result, joined to a message that keeps one', () => {
      const think = { role: 'assistant', text: '', toolUses: [] };
      const wordsRow = { role: 'user', text: WORDS, toolUses: [] };
      const MORE = 'Typed again later: '.padEnd(3000, 'v');
      const apiUser = (...blocks) => ({ role: 'user', content: blocks });
      const apiAsst = (...blocks) => ({ role: 'assistant', content: blocks });
      const apiText = (text) => ({ type: 'text', text });
      const apiCall = (id) => ({ type: 'tool_use', id, name: 'Bash', input: { command: `cat notes-${id}.txt` } });
      const apiResult = (id) => ({ type: 'tool_result', tool_use_id: id, content: `RESULT-${id} ${'x'.repeat(4000)}` });
      // A call row of an assistant message is a group of its own; the result `p` is a task result, which is never cut.
      function sceneOf(rows, { trim = [] } = {}) {
        let g = 0;
        const group = rows.map((m) => (m.role === 'assistant' ? g++ : -1));
        const candidates = [];
        rows.forEach((m, i) => (m.toolResults || []).forEach((r) => candidates.push({ ...item(r.tool_use_id, { score: 0, resIdx: i, task: r.tool_use_id === 'p' }), useIdx: rows.findIndex((x) => (x.toolUses || []).some((u) => u.tool_use_id === r.tool_use_id)) })));
        return { candidates, shape: shapeOf(rows, candidates, { rows: rows.map((m, i) => (trim.includes(i) ? { ...m, trimDrop: true } : m)), group, keepFrom: rows.length }) };
      }
      const joined = (...texts) => listTokens([apiUser(apiText('Task.')), apiAsst(apiCall('p')), apiUser(apiResult('p'), ...texts.map(apiText)), apiAsst(apiText('Done.'))]);

      it('the words after a row of thinking come to the result that stays: one message at the rate of a text beside a result, and the prediction is the installed list', () => {
        const rows = [task, callRow('p'), resultRow('p'), think, wordsRow, callRow('d'), resultRow('d'), done];
        const { candidates, shape } = sceneOf(rows);
        // The call of d and its result go; the thinking goes; the result of p and the words are one message with the words at 0.363, where they were at 0.287.
        expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(joined(WORDS), 4);
      });

      it('nothing decided: the list that build writes holds the words beside the result that stays, and the tracker has not taken their discount', () => {
        const rows = [task, callRow('a'), resultRow('a'), think, wordsRow, done];
        const { shape } = sceneOf(rows);
        const installed = listTokens([apiUser(apiText('Task.')), apiAsst(apiCall('a')), apiUser(apiResult('a'), apiText(WORDS)), apiAsst(apiText('Done.'))]);
        expect(listOf(rows) - shape.tracker().removed()).toBeCloseTo(installed, 4);
      });

      it('the order of the rows does not matter: the words before the row of thinking and the result after it are one message the same way', () => {
        // Not an order the host writes (the words come after the results), but the tracker joins the runs, whichever of them holds the result.
        const rows = [task, callRow('p'), wordsRow, think, resultRow('p'), callRow('d'), resultRow('d'), done];
        const { candidates, shape } = sceneOf(rows);
        expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(joined(WORDS), 4);
      });

      it('two rows of thinking join three user rows: the words of both rows are beside the result that stays', () => {
        const rows = [task, callRow('p'), resultRow('p'), think, wordsRow, think, { role: 'user', text: MORE, toolUses: [] }, callRow('d'), resultRow('d'), done];
        const { candidates, shape } = sceneOf(rows);
        expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(joined(WORDS, MORE), 4);
      });

      it('no result stays in the joined message: the words keep the rate they had, and nothing is taken off for them', () => {
        const rows = [task, callRow('a'), resultRow('a'), think, wordsRow, done];
        const { candidates, shape } = sceneOf(rows);
        const after = listTokens([apiUser(apiText('Task.'), apiText(WORDS)), apiAsst(apiText('Done.'))]);
        expect(floorPrediction(candidates, listOf(rows), undefined, shape)).toBeCloseTo(after, 4);
      });

      it('no result in either message: the rows are joined and the words keep their own rate', () => {
        const rows = [task, think, wordsRow, done];
        const { shape } = sceneOf(rows);
        const installed = listTokens([apiUser(apiText('Task.'), apiText(WORDS)), apiAsst(apiText('Done.'))]);
        expect(listOf(rows) - shape.tracker().removed()).toBeCloseTo(installed, 4);
      });

      it('the words of a row that the agent trim removes are gone with it: they cost nothing beside the result that stays', () => {
        const short = { role: 'user', text: 'Ok.', toolUses: [] };
        const rows = (row) => [task, callRow('p'), resultRow('p'), think, row, callRow('d'), resultRow('d'), done];
        const long = sceneOf(rows(wordsRow), { trim: [4] });
        const brief = sceneOf(rows(short), { trim: [4] });
        expect(long.shape.tracker().removed()).toBeCloseTo(brief.shape.tracker().removed(), 6);
        // The same row kept costs more than it did, and the tracker says so.
        expect(sceneOf(rows(wordsRow)).shape.tracker().removed()).toBeLessThan(long.shape.tracker().removed());
      });

      it('a decision on the result in the joined message: cut, the words are at their own rate; taken back, they are beside it again', () => {
        const rows = [task, callRow('a'), resultRow('a'), think, wordsRow, done];
        const { candidates: [a], shape } = sceneOf(rows);
        const baseline = shape.tracker().removed();
        const dropped = shape.shed([a], 'drop');
        const stepped = shape.tracker();
        stepped.set(a, 'drop');
        expect(stepped.removed()).toBeCloseTo(dropped, 6);
        stepped.set(a, 'full');
        expect(stepped.removed()).toBeCloseTo(baseline, 6);
        stepped.set(a, 'trace');
        stepped.set(a, 'drop');
        expect(stepped.removed()).toBeCloseTo(dropped, 6);
        stepped.set(a, 'trace');
        stepped.set(a, 'full');
        expect(stepped.removed()).toBeCloseTo(baseline, 6);
        // The words cost 0.076 a character more beside the result than alone: the cut that takes the result gives that back.
        expect(dropped - baseline).toBeGreaterThan(alone);
      });
    });

    // With a block rate under the constant of a message (40.5) a message costs nothing at least, its text and its blocks together. The words of the user that no result stands
    // beside any more cost less (0.287 a character for 0.363), and the floor is held to the text the message has then: a message that costs nothing before and after the change
    // of class gives back nothing for its words, and one that crosses the floor gives back only what stands above it. A message of the user that gains a result takes the same
    // difference the other way (`loss`).
    describe('the class of the words that stay is taken inside the zero floor of their message (a block rate under the constant of a message)', () => {
      const RAWS = [undefined, '{"RATE_BLOCK":1}', '{"RATE_BLOCK":10}', '{"RATE_BLOCK":20}', '{"RATE_BLOCK":40}'];
      // Words of `n` characters. At a block rate of 10 a message of one block costs nothing up to 106 characters at the rate of the user's words and up to 84 at the rate of a
      // text beside a result, so 95 characters cost something beside a result and nothing alone.
      const typed = (n) => 'Typed during the tool turn: '.padEnd(n, 'w');
      const LENGTHS = [30, 95, 150, 400];
      const stepOf = (id, said) => ({ role: 'assistant', text: said, toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } }] });
      const withWords = (id, text) => ({ ...resultRow(id), text });
      const apiUser = (...texts) => ({ role: 'user', content: texts.map((text) => ({ type: 'text', text })) });
      const rateName = (raw) => `RATE_BLOCK ${raw ? JSON.parse(raw).RATE_BLOCK : 'at its default'}`;

      for (const raw of RAWS) {
        const rates = ratesFrom(raw);
        for (const n of LENGTHS) {
          it(`the result of the message goes and the words stay in it: the prediction is the list that is left: ${n} characters, ${rateName(raw)}`, () => {
            const rows = [task, stepOf('a', 'Step 1.'), withWords('a', typed(n)), done];
            const candidates = [{ ...item('a', { score: 0, resIdx: 2 }), useIdx: 1 }];
            const shape = shapeOf(rows, candidates, { group: [-1, 0, -1, 1], keepFrom: rows.length, rates });
            const after = [task, { role: 'assistant', text: 'Step 1.', toolUses: [] }, { role: 'user', text: typed(n), toolUses: [] }, done];
            expect(floorPrediction(candidates, listOf(rows, rates), rates, shape)).toBeCloseTo(listOf(after, rates), 4);
          });

          it(`the call is dropped as well and the words join the message before them: the prediction is the list that is left: ${n} characters, ${rateName(raw)}`, () => {
            const rows = [task, callRow('d'), withWords('d', typed(n)), done];
            const candidates = [{ ...item('d', { score: 0, resIdx: 2 }), useIdx: 1 }];
            const shape = shapeOf(rows, candidates, { group: [-1, 0, -1, 1], keepFrom: rows.length, rates });
            const after = [apiUser('Task.', typed(n)), { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] }];
            expect(floorPrediction(candidates, listOf(rows, rates), rates, shape)).toBeCloseTo(listTokens(after, rates), 4);
          });

          it(`a row of thinking is dropped and the words join the message of a result that stays: the list that build writes: ${n} characters, ${rateName(raw)}`, () => {
            const small = { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'p', text: 'ok', isError: false }] };
            const rows = [task, callRow('p'), small, { role: 'assistant', text: '', toolUses: [] }, { role: 'user', text: typed(n), toolUses: [] }, done];
            const shape = shapeOf(rows, [], { group: [-1, 0, -1, 1, -1, 2], keepFrom: rows.length, rates });
            const after = [task, callRow('p'), { ...small, text: typed(n) }, done];
            expect(listOf(rows, rates) - shape.tracker().removed()).toBeCloseTo(listOf(after, rates), 4);
          });
        }

        it(`controls: a result with no words, and a message that keeps another result, are as before: ${rateName(raw)}`, () => {
          const bare = [task, stepOf('a', 'Step 1.'), resultRow('a'), done];
          const a = { ...item('a', { score: 0, resIdx: 2 }), useIdx: 1 };
          const bareShape = shapeOf(bare, [a], { group: [-1, 0, -1, 1], keepFrom: bare.length, rates });
          expect(floorPrediction([a], listOf(bare, rates), rates, bareShape)).toBeCloseTo(listOf([task, { role: 'assistant', text: 'Step 1.', toolUses: [] }, done], rates), 4);
          // Two results in one message and the words after them: the result of a goes, the result of b stays and the words stay beside it.
          const results = (...ids) => ids.map((id) => resultRow(id).toolResults[0]);
          const both = [task, { ...stepOf('a', 'Step 1.'), toolUses: [...stepOf('a', '').toolUses, ...stepOf('b', '').toolUses] }, { role: 'user', text: typed(30), toolUses: [], toolResults: results('a', 'b') }, done];
          const shape = shapeOf(both, [a], { group: [-1, 0, -1, 1], keepFrom: both.length, rates });
          const left = [task, stepOf('b', 'Step 1.'), { role: 'user', text: typed(30), toolUses: [], toolResults: results('b') }, done];
          expect(floorPrediction([a], listOf(both, rates), rates, shape)).toBeCloseTo(listOf(left, rates), 4);
        });
      }

      it('the order of the decisions does not matter and a decision taken back leaves what it found, at a block rate where the words cross the floor', () => {
        const rates = ratesFrom('{"RATE_BLOCK":10}');
        const rows = [task, stepOf('a', 'Step 1.'), withWords('a', typed(95)), stepOf('b', 'Step 2.'), withWords('b', typed(30)), done];
        const candidates = [{ ...item('a', { score: 0, resIdx: 2 }), useIdx: 1 }, { ...item('b', { score: 0, resIdx: 4 }), useIdx: 3 }];
        const shape = shapeOf(rows, candidates, { group: [-1, 0, -1, 1, -1, 2], keepFrom: rows.length, rates });
        const [a, b] = candidates;
        const once = shape.shed([a, b], 'drop');
        const run = (...moves) => { const t = shape.tracker(); for (const [c, keep] of moves) t.set(c, keep); return t.removed(); };
        expect(run([a, 'drop'], [b, 'drop'])).toBeCloseTo(once, 6);
        expect(run([b, 'drop'], [a, 'drop'])).toBeCloseTo(once, 6);
        expect(run([a, 'trace'], [b, 'trace'], [a, 'drop'], [b, 'drop'])).toBeCloseTo(once, 6);
        expect(run([a, 'drop'], [b, 'drop'], [a, 'full'], [b, 'full'])).toBeCloseTo(0, 6);
        expect(run([a, 'drop'], [a, 'full'])).toBeCloseTo(0, 6);
        expect(run([a, 'trace'], [a, 'full'])).toBeCloseTo(0, 6);
      });
    });

    // The stages that move text take it out of the rows before the list is built: a tag of pasted text becomes a trace in its row. The host's list holds what they leave, so the words of
    // the user in a message are read from those rows (`rows` of shapeOf; `messages` are the rows the stages started from): the text that is gone has no class to change, and the
    // tokens it cost are off the base already.
    describe('the words of a user row whose tag the paste stage moved are counted from the row that is left', () => {
      const OWN = 'Please check the report below and tell me what you think of it.';
      const inner = (n) => 'alpha '.repeat(Math.ceil(n / 6)).slice(0, n);
      const PATH = '/state/compaction-pastes/sess/0123456789abcdef0123456789abcdef.txt';
      const asks = (n) => ({ role: 'user', text: `${OWN} <pasted_content id="1">${inner(n)}</pasted_content>`, toolUses: [] });
      const moved = (n) => ({ role: 'user', text: `${OWN} ${pasteTrace(n, inner(n), PATH)}`, toolUses: [] });
      const stepRow = (id) => ({ role: 'assistant', text: 'Step 1.', toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } }] });
      const bare = { role: 'assistant', text: 'Step 1.', toolUses: [] };
      const think = { role: 'assistant', text: '', toolUses: [] };
      // The host holds the user rows between two assistant messages as one message.
      function hostList(rows, rates) {
        const api = [];
        for (const m of rows) {
          const content = m.role === 'assistant'
            ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input })), ...(!m.text && !m.toolUses.length ? [{ type: 'thinking', thinking: 'Considering the next step.' }] : [])]
            : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : [])];
          if (m.role === 'user' && api[api.length - 1]?.role === 'user') api[api.length - 1].content.push(...content); else api.push({ role: m.role, content });
        }
        return listTokens(api, rates);
      }
      const resultOf = (id, resIdx, extra = {}) => ({ ...item(id, { score: 0, resIdx, ...extra }), useIdx: resIdx - 1 });

      for (const raw of [undefined, '{"RATE_BLOCK":10}']) {
        const rates = ratesFrom(raw);
        for (const n of [2000, 10000, 30000]) {
          it(`the result goes and the words of the row after it stay beside nothing: the prediction is the list that is left: a tag of ${n} characters, ${raw ? 'RATE_BLOCK 10' : 'the default block rate'}`, () => {
            const messages = [task, stepRow('a'), resultRow('a'), asks(n), done];
            const left = [task, stepRow('a'), resultRow('a'), moved(n), done];
            const candidates = [resultOf('a', 2)];
            const shape = shapeOf(messages, candidates, { rows: left, group: [-1, 0, -1, -1, 1], keepFrom: left.length, rates });
            expect(floorPrediction(candidates, hostList(left, rates), rates, shape)).toBeCloseTo(hostList([task, bare, moved(n), done], rates), 4);
          });

          it(`the words of a row that held no result join the message of a result that stays: the prediction is the list that is left: a tag of ${n} characters, ${raw ? 'RATE_BLOCK 10' : 'the default block rate'}`, () => {
            const messages = [task, callRow('p'), resultRow('p'), think, asks(n), callRow('d'), resultRow('d'), done];
            const left = [task, callRow('p'), resultRow('p'), think, moved(n), callRow('d'), resultRow('d'), done];
            const candidates = [resultOf('d', 6), resultOf('p', 2, { task: true })];
            const shape = shapeOf(messages, candidates, { rows: left, group: [-1, 0, -1, 1, -1, 2, -1, 3], keepFrom: left.length, rates });
            expect(floorPrediction(candidates, hostList(left, rates), rates, shape)).toBeCloseTo(hostList([task, callRow('p'), { ...resultRow('p'), text: moved(n).text }, done], rates), 4);
          });
        }
      }

      it('the stage moved nothing (the rows are the rows it started from): the words stay as they are and the change of class is theirs', () => {
        const messages = [task, stepRow('a'), resultRow('a'), asks(10000), done];
        const candidates = [resultOf('a', 2)];
        const shape = shapeOf(messages, candidates, { group: [-1, 0, -1, -1, 1], keepFrom: messages.length });
        expect(floorPrediction(candidates, hostList(messages), undefined, shape)).toBeCloseTo(hostList([task, bare, messages[3], done]), 4);
        // The same shape from the rows it started from, given as the rows: nothing differs.
        const same = shapeOf(messages, candidates, { rows: messages, group: [-1, 0, -1, -1, 1], keepFrom: messages.length });
        expect(same.shed(candidates, 'trace')).toBeCloseTo(shape.shed(candidates, 'trace'), 6);
      });

      it('the row of the tag is apart from the result by an answer of the assistant: no result stands beside it, before or after the stage', () => {
        const answer = { role: 'assistant', text: 'Looking at the report.', toolUses: [] };
        const messages = [task, stepRow('a'), resultRow('a'), answer, asks(10000), done];
        const left = [task, stepRow('a'), resultRow('a'), answer, moved(10000), done];
        const candidates = [resultOf('a', 2)];
        const shape = shapeOf(messages, candidates, { rows: left, group: [-1, 0, -1, 1, -1, 2], keepFrom: left.length });
        expect(floorPrediction(candidates, hostList(left), undefined, shape)).toBeCloseTo(hostList([task, bare, answer, moved(10000), done]), 4);
      });

      it('a row of an agent that the stage moved holds no words of the user before or after it: the shape is the same from either row', () => {
        const agent = { role: 'user', text: `<teammate-message teammate_id="w1">${inner(8000)}</teammate-message>`, toolUses: [] };
        const trace = { role: 'user', text: `[agent message moved at compaction, not from the user: ${PATH} (8000 chars, 8000 bytes); from w1]`, toolUses: [] };
        const messages = [task, stepRow('a'), resultRow('a'), agent, done];
        const candidates = [resultOf('a', 2)];
        const before = shapeOf(messages, candidates, { group: [-1, 0, -1, -1, 1], keepFrom: messages.length });
        const left = shapeOf(messages, candidates, { rows: [task, stepRow('a'), resultRow('a'), trace, done], group: [-1, 0, -1, -1, 1], keepFrom: messages.length });
        expect(left.shed(candidates, 'trace')).toBeCloseTo(before.shed(candidates, 'trace'), 6);
        expect(left.shed(candidates, 'drop')).toBeCloseTo(before.shed(candidates, 'drop'), 6);
      });

      it('a row that holds the result and the tag together: the words are counted from the row that is left, as in a row that holds no result', () => {
        const withText = (text) => ({ ...resultRow('a'), text });
        const messages = [task, stepRow('a'), withText(asks(10000).text), done];
        const left = [task, stepRow('a'), withText(moved(10000).text), done];
        const candidates = [resultOf('a', 2)];
        const group = [-1, 0, -1, 1];
        const shape = shapeOf(messages, candidates, { rows: left, group, keepFrom: left.length });
        const same = shapeOf(left, candidates, { group, keepFrom: left.length });
        expect(shape.shed(candidates, 'trace')).toBeCloseTo(same.shed(candidates, 'trace'), 6);
        expect(shape.shed(candidates, 'drop')).toBeCloseTo(same.shed(candidates, 'drop'), 6);
      });
    });
  });

  it('rows from keepFrom on keep their handles and stay as they are', () => {
    const { rows, group, candidates } = parallel(2, 5);
    const shape = shapeOf(rows, candidates, { group, keepFrom: 4 });
    // Only the first batch (rows 1 to 3) is rebuilt: the candidates of the second (rows 4 and 5) change nothing.
    const [first, second] = [candidates.filter((c) => c.resIdx === 2), candidates.filter((c) => c.resIdx === 5)];
    expect(shape.shed(second, 'drop')).toBeCloseTo(0, 6);
    expect(shape.shed(first, 'drop')).toBeCloseTo(2 * msg(5), 6);
  });

  it('a row of text results from keepFrom on is rebuilt by build, and the messages delivered after it become one block of it', () => {
    const { rows, group, candidates } = parallel(2, 5);
    // 4 messages came after the results of the second batch (row 5): the host holds them as blocks of their own, build writes them into the text of the row.
    const queued = new Map([[5, ['a', 'b', 'c', 'd']]]);
    const shape = shapeOf(rows, candidates.filter((c) => c.resIdx === 2), { group, keepFrom: 4, queued });
    // The row has 5 results and 4 deliveries (9 blocks) in the host's list and 5 results and one text block (6) in the built one, whatever is decided.
    expect(shape.tracker().removed()).toBeCloseTo(msg(9) - msg(6), 6);
    // Rows that keep their handle (a result that is no text) get their deliveries back from the host as they were.
    const image = rows.map((m, i) => (i === 5 ? { ...m, toolResults: m.toolResults.map((r, k) => (k === 0 ? { ...r, result: [{ type: 'image' }] } : r)) } : m));
    expect(shapeOf(image, [], { group, keepFrom: 4, queued }).tracker().removed()).toBeCloseTo(0, 6);
  });

  it('with a low block rate the floor of a message is on its text and its blocks together: a message that costs nothing is taken off the list as nothing', () => {
    const [call, text] = ['cat notes-a.txt', `RESULT-a ${'x'.repeat(300)}`];
    const use = { tool_use_id: 'a', tool: 'Bash', input: { command: call } };
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }, { role: 'assistant', text: 'Step 1.', toolUses: [use] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'a', text, isError: false }] }, { role: 'assistant', text: 'Done.', toolUses: [] }];
    const group = [-1, 0, -1, 1];
    const before = [{ role: 'user', content: 'Task.' }, { role: 'assistant', content: [{ type: 'text', text: 'Step 1.' }, { type: 'tool_use', id: 'a', name: 'Bash', input: { command: call } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: text }] }, { role: 'assistant', content: 'Done.' }];
    // With the call and its result dropped, the assistant keeps its text and the message of the result is gone.
    const after = [{ role: 'user', content: 'Task.' }, { role: 'assistant', content: 'Step 1.' }, { role: 'assistant', content: 'Done.' }];
    for (const raw of [undefined, '{"RATE_BLOCK":1}', '{"RATE_BLOCK":20}', '{"RATE_BLOCK":40}']) {
      const rates = ratesFrom(raw);
      const candidates = [{ ...item('a', { resIdx: 2, chars: 300 }), useIdx: 1 }];
      const shape = shapeOf(rows, candidates, { group, keepFrom: rows.length, rates });
      // At RATE_BLOCK 1 the assistant message (a short text and a call) costs nothing, and at 20 it costs nothing once the call is gone: the text of the call is no
      // part of what the list loses then.
      expect(floorPrediction(candidates, listTokens(before, rates), rates, shape), String(raw)).toBeCloseTo(listTokens(after, rates), 6);
    }
  });

  it('a row of thinking is dropped and the rows of one message are one: the overhead build takes off whatever is decided, and what the decisions take comes on top of it', () => {
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }, { role: 'assistant', text: '', toolUses: [] }, { role: 'assistant', text: 'Look.', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: { command: 'cat a' } }] }, { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'a', text: 'out', isError: false }] },
      { role: 'user', text: 'Last.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];
    const group = [-1, 0, 0, 0, -1, -1, 1];
    const candidates = [{ ...item('a', { resIdx: 4 }), useIdx: 3 }];
    const shape = shapeOf(rows, candidates, { group, keepFrom: rows.length });
    const none = shape.tracker();
    // The thinking block is gone: three blocks (thinking, text, call) become two (text, call).
    expect(none.removed()).toBeCloseTo(msg(3) - msg(2), 6);
    const traced = shape.tracker();
    traced.set(candidates[0], 'trace');
    // The trace takes the block of the call and the message of the result on top of the thinking block, and the words after the result ('Last.') cost RATE_OWN a
    // character instead of RATE_NOTE once no result stands beside them.
    const { RATE_NOTE, RATE_OWN } = ratesFrom(undefined);
    const alone = (RATE_NOTE - RATE_OWN) * 'Last.'.length;
    expect(traced.removed() - none.removed()).toBeCloseTo(msg(2) - msg(1) + (msg(2) - msg(1)) + alone, 6);
    expect(traced.removed()).toBeCloseTo(msg(3) - msg(2) + (msg(2) - msg(1)) + (msg(2) - msg(1)) + alone, 6);
  });

  it('the deliveries after a row are one block of the rebuilt row: the blocks of the rest are given back', () => {
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }, { role: 'assistant', text: 'Step.', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: { command: 'cat a' } }] },
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'a', text: 'out', isError: false }] }, { role: 'assistant', text: 'Next.', toolUses: [] }, { role: 'user', text: 'Last.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];
    const group = [-1, 0, -1, 1, -1, 2];
    const candidates = [{ ...item('a', { resIdx: 2 }), useIdx: 1 }];
    const queued = new Map([[2, ['d1', 'd2', 'd3']]]);
    const shape = shapeOf(rows, candidates, { group, keepFrom: rows.length, queued });
    // The row of the result holds the result and three deliveries (4 blocks): rebuilt, it holds their one text and the result (2 blocks); traced, the one text (1).
    expect(shape.tracker().removed()).toBeCloseTo(msg(4) - msg(2), 6);
    expect(shape.shed(candidates, 'trace')).toBeCloseTo(msg(4) - msg(1) + (msg(2) - msg(1)), 6);
  });

  it('a notification row replaced by a trace is one block as before, and one removed leaves only its deliveries; a row the agent trim removes is gone', () => {
    const rows = [{ role: 'user', text: 'Task.', toolUses: [] }, { role: 'assistant', text: 'Hello.', toolUses: [] }, { role: 'user', text: 'NOTE', toolUses: [] }, { role: 'assistant', text: 'Next.', toolUses: [] },
      { role: 'user', text: 'IDLE', toolUses: [] }, { role: 'assistant', text: 'Next.', toolUses: [] }, { role: 'user', text: 'Last.', toolUses: [] }, { role: 'assistant', text: 'Done.', toolUses: [] }];
    const group = [-1, 0, -1, 1, -1, 2, -1, 3];
    const note = { ...item('note', { resIdx: 2 }), note: true, useIdx: -1 };
    // Two deliveries of a coordinator (a text at the rate of a reminder before and after the replacement, so no rate changes): the shape counts blocks and messages here.
    const delivered = ['The coordinator sent a message while you were working:\nd1', 'The coordinator sent a message while you were working:\nd2'];
    const shape = shapeOf(rows, [note], { group, keepFrom: rows.length, queued: new Map([[2, delivered]]) });
    // The row holds its text and two deliveries (3 blocks): a trace or a short copy carries them in one text, a drop leaves the deliveries in one text too.
    expect(shape.shed([note], 'trace')).toBeCloseTo(msg(3) - msg(1), 6);
    expect(shape.shed([note], 'drop')).toBeCloseTo(msg(3) - msg(1), 6);
    const alone = shapeOf(rows, [{ ...note, resIdx: 2 }], { group, keepFrom: rows.length });
    expect(alone.shed([note], 'trace')).toBeCloseTo(0, 6);
    expect(alone.shed([note], 'drop')).toBeCloseTo(msg(1), 6);
    const trimmed = shapeOf(rows, [], { rows: rows.map((m, i) => (i === 4 ? { ...m, trimDrop: true } : m)), group, keepFrom: rows.length });
    expect(trimmed.tracker().removed()).toBeCloseTo(msg(1), 6);
  });

  it('a result whose trace is longer than its call and result is no pinned one when its blocks pay for the difference: the floor, the manual plan, the cascade and the gate count it', () => {
    // 25 calls and results of a dozen characters: the text of each (about 25 tokens) is shorter than its trace (about 38), so by the text alone every one would stay whole; each
    // takes its call block and its result block off the list, which is worth more (a message of 2 blocks is 50.3 tokens: the one block of the calls and the one of the results that come off last).
    const text = () => parallel(1, 25, { chars: 0 });
    const { rows, candidates, shape } = text();
    expect(shape.marginal(candidates[0])).toBeCloseTo(msg(2), 6);
    // Asking is no deciding: the shape is as it was, whichever result is asked in whatever order.
    expect(shape.marginal(candidates[7])).toBeCloseTo(msg(2), 6);
    expect(shape.marginal(candidates[0])).toBeCloseTo(msg(2), 6);
    expect(shape.shed(candidates, 'trace')).toBeCloseTo(msg(25) - msg(1) + msg(25), 6);
    // Without the shape the text decides, as before: nothing is removable, the floor is the list, the cascade has nothing to cut.
    expect(floorPrediction(candidates, 100000)).toBe(100000);
    expect(manualPlan(candidates, 100000).predicted).toBe(100000);
    expect(cutInTokens(candidates, rows, undefined).removable).toBe(0);
    expect(cascade(text().candidates, 60000, 59000)).toMatchObject({ pass: 'drop', predicted: 60000 });
    // With it the blocks count: the floor is under the list less the overhead of the whole message, the plan traces them, the gate sees the cut, the cascade reaches its target.
    expect(floorPrediction(candidates, 100000, undefined, shape)).toBeLessThan(100000 - shape.shed(candidates, 'drop'));
    expect(manualPlan(candidates, 100000, undefined, shape).predicted).toBeLessThan(100000 - 1500);
    const cut = cutInTokens(candidates, rows, undefined, 0, undefined, 0, shape);
    expect(cut.removable).toBeGreaterThan(1500);
    expect(cut.removable).toBeLessThan(shape.shed(candidates, 'trace'));
    const fresh = text();
    const run = cascade(fresh.candidates, 60000, 59000, undefined, fresh.shape);
    expect(run.pass).toBe('short_or_trace');
    expect(run.predicted).toBeLessThanOrEqual(59000);
    expect(fresh.candidates.some((c) => c.keep === 'trace')).toBe(true);
  });

  it('a result stays pinned when its blocks do not pay for the difference, and a task call always does', () => {
    // A trace of 400 characters (about 230 tokens) costs more than the blocks of its call and result give back (50.3).
    const long = parallel(1, 25, { chars: 0 });
    for (const c of long.candidates) c.trace = 't'.repeat(400);
    expect(floorPrediction(long.candidates, 100000, undefined, long.shape)).toBe(100000);
    expect(manualPlan(long.candidates, 100000, undefined, long.shape).predicted).toBe(100000);
    expect(cutInTokens(long.candidates, long.rows, undefined, 0, undefined, 0, long.shape).removable).toBe(0);
    expect(cascade(long.candidates, 60000, 59000, undefined, long.shape)).toMatchObject({ pass: 'drop', predicted: 60000 });
    const tasks = parallel(1, 25, { chars: 0 });
    for (const c of tasks.candidates) c.task = true;
    expect(floorPrediction(tasks.candidates, 100000, undefined, tasks.shape)).toBe(100000);
    expect(cutInTokens(tasks.candidates, tasks.rows, undefined, 0, undefined, 0, tasks.shape).removable).toBe(0);
  });

  it('the floor, the manual plan, the cascade and the gate count the overhead on top of the costs of the candidates, from the one shape', () => {
    const { rows, candidates, shape } = parallel(1, 25);
    const drop = shape.shed(candidates, 'drop');
    const trace = shape.shed(candidates, 'trace');
    expect(drop).toBeGreaterThan(2000);
    expect(floorPrediction(candidates, 100000) - floorPrediction(candidates, 100000, undefined, shape)).toBeCloseTo(drop, 6);
    expect(Math.abs(manualPlan(candidates, 100000).predicted - manualPlan(candidates, 100000, undefined, shape).predicted - trace)).toBeLessThan(1);
    expect(cutInTokens(candidates, rows, undefined, 0, undefined, 0, shape).removable - cutInTokens(candidates, rows, undefined).removable).toBeCloseTo(trace, 6);
    // The target is under what the traces reach with the costs alone (about 15 300 tokens of 60 000), above what they reach with the overhead (about 13 100).
    const bare = cascade(candidates, 60000, 14000);
    expect(bare.pass).toBe('drop');
    expect(bare.predicted).toBeGreaterThan(14000);
    const counted = cascade(candidates, 60000, 14000, undefined, shape);
    expect(counted.pass).toBe('short_or_trace');
    expect(counted.predicted).toBeLessThanOrEqual(14000);
    expect(candidates.some((c) => c.keep === 'drop')).toBe(false);
  });

  // A notification row that is replaced is one text block with the blocks delivered after it (build): the replacement or nothing, and each delivery in an envelope. listTokens counts
  // that block at the rate of the words of the user when a message of the user is among the deliveries, the deliveries of a coordinator and the envelopes included, where apart,
  // as the host holds them, they cost the rate of a reminder; in a message that holds a result they cost that rate whatever they are.
  describe('a notification row replaced with the blocks delivered after it is one text block', () => {
    const { RATE_NOTE, RATE_TRACE } = ratesFrom(undefined);
    const USER = `The user sent a new message while you were working:\n${'Typed during the tool turn. '.padEnd(1000, 'w')}\n\nThis is how Claude Code surfaces messages`;
    const COORD = (k) => `The coordinator sent a message while you were working:\nCOORD-${k} ${'c'.repeat(3000)}`;
    const REPORT = `[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>b1</task-id>\n<summary>Agent finished</summary>\n<result>REPORT ${'n'.repeat(4000)}</result>\n</task-notification>`;
    const TRACE = `[compacted] background task notification (Agent finished) - ${REPORT.length} chars removed`;
    // The text build writes for the row: the replacement (none for a drop) and each delivery in an envelope of its own, one per line.
    const carried = (text, blocks) => [...(text ? [text] : []), ...blocks.map((b, k) => `<system-reminder id="jev-${k + 1}">\n${b}\n</system-reminder id="jev-${k + 1}">`)].join('\n');
    const chars = (blocks) => blocks.reduce((n, b) => n + b.length, 0);
    const task = { role: 'user', text: 'Task.', toolUses: [] };
    const hello = { role: 'assistant', text: 'Hello.', toolUses: [] };
    const stepRow = (ids, text) => ({ role: 'assistant', text, toolUses: ids.map((id) => ({ tool_use_id: id, tool: 'Bash', input: { command: `cat notes-${id}.txt` } })) });
    const done = { role: 'assistant', text: 'Done.', toolUses: [] };
    const thinking = { role: 'assistant', text: '', toolUses: [] };
    const noteRow = { role: 'user', text: REPORT, toolUses: [] };
    const resultsRow = (ids) => ({ role: 'user', text: '', toolUses: [], toolResults: ids.map((id) => ({ tool_use_id: id, text: `RESULT-${id} ${'x'.repeat(4000)}`, isError: false })) });
    // The API form of rows: the rows of the user in a run are one message, each row's results before its text, and the blocks delivered after a row come after its blocks.
    const apiList = (rows, delivered = new Map()) => {
      const out = [];
      rows.forEach((m, i) => {
        const content = m.role === 'assistant'
          ? [...(m.text ? [{ type: 'text', text: m.text }] : []), ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input })), ...(!m.text && !m.toolUses.length ? [{ type: 'thinking', thinking: 'Considering the next step.' }] : [])]
          : [...(m.toolResults || []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text })), ...(m.text ? [{ type: 'text', text: m.text }] : []), ...(delivered.get(i) || []).map((text) => ({ type: 'text', text }))];
        if (m.role === 'user' && out.length && out[out.length - 1].role === 'user') out[out.length - 1].content.push(...content); else out.push({ role: m.role, content });
      });
      return out;
    };
    // The candidate of the notification row at `at`, with the characters build adds in the envelopes of the blocks delivered after it.
    const noteFor = (at, blocks, text = REPORT) => ({
      ...item(`note-${at}`, { score: 0, resIdx: at }), note: true, useIdx: -1, summary: 'Agent finished', trace: TRACE, res: { text, isError: false }, resultChars: text.length,
      envelope: carried(TRACE, blocks).length - TRACE.length - chars(blocks), envelopeDrop: carried('', blocks).length - chars(blocks),
    });
    // The notification alone in its message (after the greeting), or after the row of a result in the message of that result. `blocks` are delivered after the notification.
    function scene(blocks, { result = false, trim = false, said = true, ids = ['a'], think = false } = {}) {
      const rows = result ? [task, stepRow(ids, said ? 'Step 1.' : ''), resultsRow(ids), ...(think ? [thinking] : []), noteRow, done] : [task, hello, noteRow, done];
      const group = result ? (think ? [-1, 0, -1, 1, -1, 2] : [-1, 0, -1, -1, 1]) : [-1, 0, -1, 1];
      const at = rows.indexOf(noteRow);
      const note = noteFor(at, blocks);
      const results = result ? ids.map((id) => ({ ...item(id, { score: 0, resIdx: 2 }), useIdx: 1 })) : [];
      const kept = results[0];
      const candidates = [...results, note];
      const queued = new Map([[at, blocks]]);
      const shape = shapeOf(rows, candidates, { rows: rows.map((m, i) => (trim && i === at ? { ...m, trimDrop: true } : m)), group, keepFrom: rows.length, queued });
      const before = listTokens(apiList(rows, queued));
      // The list when the notification is replaced as `keep` says (a trace, or a drop that leaves the deliveries) and the rest stays as it is.
      const after = (keep) => listTokens(apiList(rows.filter((m) => m !== thinking).map((m) => (m === noteRow ? { role: 'user', text: carried(keep === 'trace' ? TRACE : '', blocks), toolUses: [] } : m))));
      return { rows, note, kept, results, candidates, shape, before, after };
    }
    // What the cost of the notification itself (itemTokens: its text less the replacement and the envelopes, at the rate of a reminder) and the shape (shed) take off the list.
    const itemLoss = (c, keep) => RATE_NOTE * c.res.text.length - (keep === 'trace' ? RATE_TRACE * TRACE.length + RATE_NOTE * c.envelope : RATE_NOTE * c.envelopeDrop);
    const predicted = ({ note, shape }, keep) => itemLoss(note, keep) + shape.shed([note], keep);
    const cases = [['a message of the user', [USER]], ['a message of the user and three of a coordinator', [USER, COORD(0), COORD(1), COORD(2)]], ['a coordinator alone', [COORD(0), COORD(1), COORD(2)]], ['a coordinator and then the user', [COORD(0), USER]], ['no delivery', []]];

    for (const [label, blocks] of cases) {
      for (const keep of ['trace', 'drop']) {
        it(`${label}, ${keep}: what the shape takes off is what the installed list loses`, () => {
          const sc = scene(blocks);
          expect(predicted(sc, keep), label).toBeCloseTo(sc.before - sc.after(keep), 4);
        });
        it(`${label}, ${keep}, in the message of a result that stays: the block is a reminder's whatever it holds`, () => {
          const sc = scene(blocks, { result: true });
          expect(predicted(sc, keep), label).toBeCloseTo(sc.before - sc.after(keep), 4);
        });
      }
      it(`${label}, in the message of a result that goes too: the result and the notification dropped, the block is the words of the user when they are in it`, () => {
        const { candidates, shape, before } = scene(blocks, { result: true });
        // The call of the result goes, its message goes, and the notification leaves its deliveries in the one message that is left.
        const after = listTokens(apiList([task, stepRow([], 'Step 1.'), { role: 'user', text: carried('', blocks), toolUses: [] }, done]));
        expect(floorPrediction(candidates, before, undefined, shape), label).toBeCloseTo(after, 4);
      });
    }

    it('a notification after a row of thinking, beside a result that stays: the words of the user in its deliveries are a text beside that result, as in the installed list', () => {
      // The row of thinking is gone from the start and the host joins the row of the result to the notification; the block that replaces the notification is in a message that
      // keeps the result, so the whole of it is at the rate of a reminder, where the words of the user in the deliveries stood at their own.
      for (const [label, blocks] of cases) {
        for (const keep of ['trace', 'drop']) {
          const sc = scene(blocks, { result: true, think: true });
          expect(predicted(sc, keep), `${label}, ${keep}`).toBeCloseTo(sc.before - sc.after(keep), 4);
        }
      }
    });

    it('a notification that stays whole beside a result that goes: the words of the user in its deliveries stand in a message of no result any more', () => {
      const { kept, shape, before } = scene([USER, COORD(0)], { result: true });
      // The row of the result is gone with its call; the notification and its two deliveries stay as separate blocks of one message with no result.
      const after = listTokens(apiList([task, stepRow([], 'Step 1.'), noteRow, done], new Map([[2, [USER, COORD(0)]]])));
      expect(floorPrediction([kept], before, undefined, shape)).toBeCloseTo(after, 4);
    });

    it('the order of the decisions does not matter: a trace dropped later is a drop, and a trace taken back leaves nothing', () => {
      const { note, shape } = scene([USER, COORD(0), COORD(1)]);
      const stepped = shape.tracker();
      stepped.set(note, 'trace');
      expect(stepped.removed()).toBeCloseTo(shape.shed([note], 'trace'), 6);
      stepped.set(note, 'drop');
      expect(stepped.removed()).toBeCloseTo(shape.shed([note], 'drop'), 6);
      stepped.set(note, 'full');
      expect(stepped.removed()).toBeCloseTo(shape.tracker().removed(), 6);
    });

    it('two notifications in one message: each is a block of its own and has the class of its own deliveries', () => {
      for (const [first, second] of [[[USER], [COORD(0)]], [[COORD(0)], [USER]], [[USER], [USER]], [[COORD(0)], [COORD(1)]]]) {
        const rows = [task, hello, noteRow, { ...noteRow, text: REPORT.replace('REPORT', 'REPORT-2') }, done];
        const [one, two] = [noteFor(2, first), noteFor(3, second, rows[3].text)];
        const queued = new Map([[2, first], [3, second]]);
        const shape = shapeOf(rows, [one, two], { group: [-1, 0, -1, -1, 1], keepFrom: rows.length, queued });
        const after = [task, hello, { role: 'user', text: carried(TRACE, first), toolUses: [] }, { role: 'user', text: carried(TRACE, second), toolUses: [] }, done];
        expect(itemLoss(one, 'trace') + itemLoss(two, 'trace') + shape.shed([one, two], 'trace')).toBeCloseTo(listTokens(apiList(rows, queued)) - listTokens(apiList(after)), 4);
      }
    });

    it('a decision that splits the messages again leaves the class of the notification as it was', () => {
      // The calls of the results have no text of their own: both dropped, their message is gone and the task row and the row of the results are one message; the second one
      // traced instead, the message is back (its trace is its text) and they are two, with no result in the second.
      const { results: [a, b], note, shape } = scene([USER, COORD(0), COORD(1)], { result: true, said: false, ids: ['a', 'b'] });
      const direct = shape.tracker();
      direct.set(a, 'drop');
      direct.set(b, 'trace');
      direct.set(note, 'drop');
      const stepped = shape.tracker();
      stepped.set(note, 'drop');
      stepped.set(a, 'drop');
      stepped.set(b, 'drop');
      stepped.set(b, 'trace');
      expect(stepped.removed()).toBeCloseTo(direct.removed(), 6);
    });

    it('a row that the agent trim removes is gone with its deliveries: the words of the user in them change nothing', () => {
      const withUser = scene([USER, COORD(0), COORD(1)], { trim: true });
      const without = scene([COORD(2), COORD(0), COORD(1)], { trim: true });
      expect(withUser.shape.shed([withUser.note], 'trace')).toBeCloseTo(without.shape.shed([without.note], 'trace'), 6);
    });

    // With a block rate under the constant of a message (40.5) a message costs nothing at least, so what its structure adds to its text is no less than minus that text: the floor
    // is on the text and the blocks together. The deliveries after a row are text of its message, a block each as the host holds them, and in a row of results that build
    // rewrites they are one block with the row's text, each in its envelope. Both forms are in the text the floor is held to.
    describe('the zero floor of a message that holds deliveries (a block rate under the constant of a message)', () => {
      const SHORT = (k) => `The coordinator sent a message while you were working:\nn${k}`;
      const RAWS = [undefined, '{"RATE_BLOCK":1}', '{"RATE_BLOCK":10}', '{"RATE_BLOCK":20}', '{"RATE_BLOCK":40}'];
      // A short message of the user: the words of the user cost 0.076 a character less than a text of a reminder once no result stands beside them, and a message of this size costs nothing.
      const SHORT_USER = 'The user sent a new message while you were working:\nok go on\n\nThis is how Claude Code surfaces messages';
      const kinds = [['a short delivery', [SHORT(1)]], ['three short ones', [SHORT(1), SHORT(2), SHORT(3)]], ['a long one', [COORD(0)]], ['a message of the user and a short one', [USER, SHORT(1)]], ['a short message of the user', [SHORT_USER]], ['a short message of the user and a short one', [SHORT_USER, SHORT(1)]]];
      // A result of a few characters, so that the message it stands in holds little text.
      const tiny = (id) => ({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: `RESULT-${id} `, isError: false }] });
      const next = { role: 'user', text: 'Next.', toolUses: [] };
      const open = (id, at, extra) => ({ ...item(id, { score: 0, resIdx: at, chars: 0, ...extra }), useIdx: at - 1 });
      // The tokens before are the host's count and the envelopes that build adds to the rows it rewrites (envelopeChars, a reminder's rate a character) come on top of them.
      const wrapOf = (blocks) => carried('', blocks).length - chars(blocks);
      const floorOf = (rows, group, candidates, queued, rates, wrapped = 0) => floorPrediction(candidates, listTokens(apiList(rows, queued), rates) + RATE_NOTE * wrapped, rates, shapeOf(rows, candidates, { group, keepFrom: rows.length, queued, rates }));

      for (const raw of RAWS) {
        for (const [label, blocks] of kinds) {
          const rates = ratesFrom(raw);
          const name = `${label}, RATE_BLOCK ${raw ? JSON.parse(raw).RATE_BLOCK : 'at its default'}`;
          it(`the result of a row with deliveries goes: the message that is left is the deliveries in their envelopes, as the installed list holds it: ${name}`, () => {
            const rows = [task, stepRow(['a'], 'Step 1.'), resultsRow(['a']), done];
            const after = [task, stepRow([], 'Step 1.'), { role: 'user', text: carried('', blocks), toolUses: [] }, done];
            expect(floorOf(rows, [-1, 0, -1, 1], [{ ...item('a', { score: 0, resIdx: 2 }), useIdx: 1 }], new Map([[2, blocks]]), rates, wrapOf(blocks))).toBeCloseTo(listTokens(apiList(after), rates), 4);
          });

          it(`a notification replaced with deliveries after it: the block that replaces it costs what the installed list holds: ${name}`, () => {
            for (const keep of ['trace', 'drop']) {
              const rows = [task, hello, noteRow, done];
              const note = noteFor(2, blocks);
              const queued = new Map([[2, blocks]]);
              const shape = shapeOf(rows, [note], { group: [-1, 0, -1, 1], keepFrom: rows.length, queued, rates });
              const after = [task, hello, { role: 'user', text: carried(keep === 'trace' ? TRACE : '', blocks), toolUses: [] }, done];
              expect(predicted({ note, shape }, keep), keep).toBeCloseTo(listTokens(apiList(rows, queued), rates) - listTokens(apiList(after), rates), 4);
            }
          });

          it(`the call between two user messages is dropped and their rows are one message: the deliveries of the later row are in its text: ${name}`, () => {
            const rows = [task, stepRow(['p'], ''), tiny('p'), stepRow(['d'], ''), resultsRow(['d']), done];
            const after = [task, stepRow(['p'], ''), { role: 'user', text: carried('', blocks), toolUses: [], toolResults: tiny('p').toolResults }, done];
            const candidates = [open('p', 2, { task: true }), { ...item('d', { score: 0, resIdx: 4 }), useIdx: 3 }];
            expect(floorOf(rows, [-1, 0, -1, 1, -1, 2], candidates, new Map([[4, blocks]]), rates, wrapOf(blocks))).toBeCloseTo(listTokens(apiList(after), rates), 4);
          });

          it(`a row of thinking goes and the user rows around it are one message: the deliveries after the later row stay as blocks of it: ${name}`, () => {
            const rows = [task, stepRow(['p'], ''), tiny('p'), thinking, next, done];
            const after = [task, stepRow(['p'], ''), tiny('p'), next, done];
            // The words of the later row change their class when they join the message of the result (0.076 a character), and the floor of the joined message is held to
            // the text it has then, so the prediction is the list.
            const floor = floorOf(rows, [-1, 0, -1, 1, -1, 2], [open('p', 2, { task: true })], new Map([[4, blocks]]), rates);
            expect(floor).toBeCloseTo(listTokens(apiList(after, new Map([[3, blocks]])), rates), 4);
          });
        }
      }

      it('a result of a few characters with one short delivery after it: at a block of 1 the message costs nothing before the cut as well, and what it costs after is the envelope form', () => {
        const rows = [task, stepRow(['a'], 'Step 1.'), tiny('a'), done];
        const blocks = [SHORT(1)];
        const after = [task, stepRow([], 'Step 1.'), { role: 'user', text: carried('', blocks), toolUses: [] }, done];
        const rates = ratesFrom('{"RATE_BLOCK":1}');
        expect(floorOf(rows, [-1, 0, -1, 1], [open('a', 2)], new Map([[2, blocks]]), rates, wrapOf(blocks))).toBeCloseTo(listTokens(apiList(after), rates), 4);
      });

      it('a row that the agent trim removes takes its deliveries with it: what they say is no part of the text the floor is held to', () => {
        // The row has no text of its own and the message of the result before it holds little, so the floor is in play; deliveries of another length change nothing.
        const rows = [task, stepRow(['a'], 'Step 1.'), tiny('a'), { role: 'user', text: '', toolUses: [] }, done];
        const removed = (blocks) => shapeOf(rows, [], { rows: rows.map((m, i) => (i === 3 ? { ...m, trimDrop: true } : m)), group: [-1, 0, -1, -1, 1], keepFrom: rows.length, queued: new Map([[3, blocks]]), rates: ratesFrom('{"RATE_BLOCK":10}') }).tracker().removed();
        expect(removed([SHORT(1)])).toBeCloseTo(removed([COORD(0)]), 6);
      });

      it('a notification dropped with the words of a user among its deliveries: the discount of their class is inside the floor of the message (a rate of the words of the user under the floor)', () => {
        // The envelope that build writes around a delivery is about 160 characters, which cost more than the 30.5 that a block of 10 takes off at the default rate of the user's words,
        // so the message of a drop is above its floor unless that rate is overridden: at 0.02 a character it costs nothing, and the discount of 0.343 a character is none.
        for (const raw of ['{"RATE_BLOCK":10,"RATE_OWN":0.02}', '{"RATE_BLOCK":1,"RATE_OWN":0.02}']) {
          const rates = ratesFrom(raw);
          const rows = [task, hello, noteRow, done];
          const note = noteFor(2, [SHORT_USER]);
          const queued = new Map([[2, [SHORT_USER]]]);
          const shape = shapeOf(rows, [note], { group: [-1, 0, -1, 1], keepFrom: rows.length, queued, rates });
          const after = [task, hello, { role: 'user', text: carried('', [SHORT_USER]), toolUses: [] }, done];
          expect(predicted({ note, shape }, 'drop'), raw).toBeCloseTo(listTokens(apiList(rows, queued), rates) - listTokens(apiList(after), rates), 4);
        }
      });

      it('a short notification and rates of a reminder and of the words of the user under the floor: the message costs nothing before the drop as well, and the discount is no more than what is above the floor', () => {
        // A report of 150 characters at 0.05 a character costs less than the 30.5 that a block of 10 takes off, and the words of the user in the delivery at 0.01 even less: before the
        // drop the message holds nothing above its floor, and what the drop takes off is the report and the blocks.
        const SMALL = '[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\n<task-id>b1</task-id>\n<summary>Agent finished</summary>\n<result>ok</result>\n</task-notification>';
        for (const raw of ['{"RATE_BLOCK":10,"RATE_NOTE":0.05,"RATE_OWN":0.01}', '{"RATE_BLOCK":1,"RATE_NOTE":0.05,"RATE_OWN":0.01}']) {
          const rates = ratesFrom(raw);
          const rows = [task, hello, { role: 'user', text: SMALL, toolUses: [] }, done];
          const note = noteFor(2, [SHORT_USER], SMALL);
          const queued = new Map([[2, [SHORT_USER]]]);
          const shape = shapeOf(rows, [note], { group: [-1, 0, -1, 1], keepFrom: rows.length, queued, rates });
          const after = [task, hello, { role: 'user', text: carried('', [SHORT_USER]), toolUses: [] }, done];
          const report = rates.RATE_NOTE * (SMALL.length - note.envelopeDrop);
          expect(report + shape.shed([note], 'drop'), raw).toBeCloseTo(listTokens(apiList(rows, queued), rates) - listTokens(apiList(after), rates), 4);
        }
      });
    });
  });
});
