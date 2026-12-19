/**
 * Tests for the binding of the user's own blocks in hooks/jev-compaction.mjs (OMC_JEV_COMPACT_BINDING=active): a block of the user's words that carries a binding
 * marker stays word for word, whatever Jev would answer, and it is never sent to Jev. Without the switch the same blocks move to files as before.
 *
 * The owner's prohibitions a host summary would replace (OMC_JEV_COMPACT_BINDING=active): the module writes the marked blocks of the
 * user's rows to the binding file before the built-in summary runs, and the summary's `next` sees the file already there.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { ACTIVE_ENV, assistantRow, CASCADE, compactOnce, compactRecord, fakeDollar, filler, frozen, hostUsage, load, moduleWithLine, ownerRow, para, STATE, textsOf, withRows } from './jev-compaction-tail-harness.mjs';

const BLOCKS = { ...ACTIVE_ENV, ...CASCADE, OMC_JEV_COMPACT_BLOCKS: 'active' };
const BINDING = { ...BLOCKS, OMC_JEV_COMPACT_BINDING: 'active' };
const TRACE = '[block moved at compaction: ';

// A paragraph of exactly `n` ASCII characters that starts with `head`.
const sized = (head, n) => `${head} ${'dalej '.repeat(n).slice(0, n - head.length - 2)}.`;

const refactor = para('refactor', 400);
const nigdy = sized('Nigdy nie pushuj bez pytania.', 400);
const dont = sized('Don\u2019t push without asking.', 400);

// The owner's row with two paragraphs, then four short messages of the owner: the row lies before the tail of the stages.
const rows = (second) => withRows([ownerRow(`${refactor}\n\n${second}`), ownerRow('Note 1.'), ownerRow('Note 2.'), ownerRow('Note 3.'), ownerRow('Note 4.')], 30);
const manual = { trigger: 'manual' };

async function run(env, second) {
  return compactOnce(rows(second), { env, usage: hostUsage(150000) }, manual);
}

describe('binding of the user\'s own blocks (OMC_JEV_COMPACT_BINDING)', () => {
  it('without the switch both paragraphs of the owner move to files', async () => {
    const r = await run(BLOCKS, nigdy);
    expect(textsOf(r)).not.toContain(refactor);
    expect(textsOf(r)).not.toContain(nigdy);
    // The two paragraphs of one row leave one trace together: the text between them is in it too.
    expect(textsOf(r)).toContain(`${TRACE}${refactor.length + 2 + nigdy.length} chars in b/`);
    expect(compactRecord(r).blocks.binding).toBeUndefined();
  });

  it('with the switch and a marker in the text, the paragraph stays word for word and no request carries it', async () => {
    const r = await run({ ...BINDING, OMC_JEV_COMPACT_BINDING_MARKERS: 'nigdy,nie wolno' }, nigdy);
    expect(textsOf(r)).not.toContain(refactor);
    expect(textsOf(r)).toContain(nigdy);
    expect(r.blockRequests().length).toBeGreaterThan(0);
    for (const req of r.blockRequests()) expect(JSON.stringify(req.body)).not.toContain(nigdy);
    expect(compactRecord(r).blocks).toMatchObject({ binding: 1, binding_chars: nigdy.length });
  });

  it('with the switch and no marker variable, the default markers keep a paragraph that starts with "Don\u2019t"', async () => {
    const r = await run(BINDING, dont);
    expect(textsOf(r)).not.toContain(refactor);
    expect(textsOf(r)).toContain(dont);
    expect(compactRecord(r).blocks).toMatchObject({ binding: 1, binding_chars: dont.length });
  });
});

const BINDING_FILE = `${STATE}/compaction-binding/sess-1--main.json`;
const BINDING_ENV = { ...ACTIVE_ENV, OMC_JEV_COMPACT_BINDING: 'active' };
const FAILING = () => ({ ok: false, status: 500, headers: {}, text: 'boom' });
const HEADER = '[OMC: instructions of the user from before the compaction, word for word; a newer message of the user overrides an older one]';
const SUMMARY = { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] };

// The copy of the module that puts the blocks into the summary's messages (BINDING_INLINE = true).
let inline;
beforeAll(async () => { inline = await moduleWithLine('const BINDING_INLINE = false;', 'const BINDING_INLINE = true;'); });

/** One compaction the way the host runs it; `summary` records the files the built-in summary finds when it runs and answers with `answer`. */
async function compactRun(messages, { env = BINDING_ENV, respond, event = {}, mod, answer = SUMMARY } = {}) {
  const handlers = load(mod);
  const fake = fakeDollar({ env, messages, respond, usage: hostUsage(150000) });
  const summary = [];
  const next = async () => {
    summary.push(new Map(fake.files));
    return answer;
  };
  const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages, ...event }), next);
  return { out, summary, ...fake };
}

describe('jev-compaction: the owner\'s prohibitions go to the binding file before the host summary (OMC_JEV_COMPACT_BINDING)', () => {
  it('writes the marked block before the summary runs after a fallback, and counts it in the record', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING });
    const record = compactRecord(run);
    expect(record).toMatchObject({ result: 'fallback', binding_saved: 1 });
    const saved = JSON.parse(run.files.get(BINDING_FILE));
    expect(saved.ts).toBe(record.ts);
    expect(saved.blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
    expect(run.summary).toHaveLength(1);
    expect(run.summary[0].has(BINDING_FILE)).toBe(true);
  });

  it('writes the file when the conversation is too short for the module', async () => {
    const run = await compactRun(frozen([ownerRow('Task.'), ownerRow('Do not commit to main.'), assistantRow('Done.'), ownerRow('Thanks.'), assistantRow('Sure.')]));
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'too_few_messages', binding_saved: 1 });
    expect(JSON.parse(run.files.get(BINDING_FILE)).blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
  });

  it('writes the file in the shadow mode, where the summary always runs', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { env: { ...BINDING_ENV, OMC_JEV: 'compaction' } });
    expect(compactRecord(run)).toMatchObject({ mode: 'shadow', binding_saved: 1 });
    expect(JSON.parse(run.files.get(BINDING_FILE)).blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
  });

  it('leaves a block out when secret masking would change it, and keeps the others', async () => {
    const run = await compactRun(withRows([ownerRow('Do not use sk_live_abcdefgh12345678 in the code.'), ownerRow('Never push without asking.')], 30), { respond: FAILING });
    expect(compactRecord(run).binding_saved).toBe(1);
    const text = run.files.get(BINDING_FILE);
    expect(text).not.toContain('sk_live_abcdefgh12345678');
    expect(JSON.parse(text).blocks.map((b) => b.text)).toEqual(['Never push without asking.']);
  });

  it('writes nothing and records no count without the switch', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { env: ACTIVE_ENV, respond: FAILING });
    expect(run.files.has(BINDING_FILE)).toBe(false);
    expect(compactRecord(run)).not.toHaveProperty('binding_saved');
  });

  it('looks for the markers of OMC_JEV_COMPACT_BINDING_MARKERS in place of the default words', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.'), ownerRow('Nigdy nie pushuj bez pytania.')], 30), { env: { ...BINDING_ENV, OMC_JEV_COMPACT_BINDING_MARKERS: 'nigdy' }, respond: FAILING });
    expect(compactRecord(run).binding_saved).toBe(1);
    expect(JSON.parse(run.files.get(BINDING_FILE)).blocks.map((b) => b.text)).toEqual(['Nigdy nie pushuj bez pytania.']);
  });

  it('keeps the newest 40 blocks, each cut to 300 characters', async () => {
    const rows = Array.from({ length: 45 }, (_, k) => ownerRow(`Never ${k}. ${filler('word', 400)}`));
    const run = await compactRun(withRows(rows, 30), { respond: FAILING });
    const blocks = JSON.parse(run.files.get(BINDING_FILE)).blocks;
    expect(compactRecord(run).binding_saved).toBe(40);
    expect(blocks).toHaveLength(40);
    expect(blocks[0].text.startsWith('Never 5. ')).toBe(true);
    expect(blocks.at(-1).text.startsWith('Never 44. ')).toBe(true);
    expect(Math.max(...blocks.map((b) => b.text.length))).toBe(300);
  });

  it('appends no row to the summary while BINDING_INLINE is off', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING });
    expect(run.out.messages.map((m) => m.text)).toEqual(['SUMMARY']);
  });
});

describe('jev-compaction: the owner\'s prohibitions come back as a row of the summary (BINDING_INLINE = true)', () => {
  it('appends the marked blocks as a user row after the summary, and writes no file', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING, mod: inline });
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', binding_saved: 1 });
    expect(run.files.has(BINDING_FILE)).toBe(false);
    expect(run.out.messages).toEqual([
      { role: 'user', text: 'SUMMARY', toolUses: [] },
      { role: 'user', text: `${HEADER}\n- (message 2) Do not commit to main.`, toolUses: [] },
    ]);
  });

  it('appends the row when the conversation is too short for the module', async () => {
    const run = await compactRun(frozen([ownerRow('Task.'), ownerRow('Do not commit to main.'), assistantRow('Done.'), ownerRow('Thanks.'), assistantRow('Sure.')]), { mod: inline });
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'too_few_messages', binding_saved: 1 });
    expect(run.out.messages.at(-1).text).toBe(`${HEADER}\n- (message 2) Do not commit to main.`);
  });

  it('appends the row in the shadow mode, where the summary always runs', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { env: { ...BINDING_ENV, OMC_JEV: 'compaction' }, mod: inline });
    expect(compactRecord(run)).toMatchObject({ mode: 'shadow', binding_saved: 1 });
    expect(run.out.messages.at(-1).text).toBe(`${HEADER}\n- (message 2) Do not commit to main.`);
  });

  it('leaves out a block that secret masking would change, and keeps the others', async () => {
    const run = await compactRun(withRows([ownerRow('Do not use sk_live_abcdefgh12345678 in the code.'), ownerRow('Never push without asking.')], 30), { respond: FAILING, mod: inline });
    expect(compactRecord(run).binding_saved).toBe(1);
    const text = run.out.messages.at(-1).text;
    expect(text).not.toContain('sk_live_abcdefgh12345678');
    expect(text).toBe(`${HEADER}\n- (message 3) Never push without asking.`);
  });

  it('appends no row when the summary answers with a skip, and no row when the switch is off', async () => {
    const skipped = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING, mod: inline, answer: { skip: 'host skip' } });
    expect(skipped.out).toEqual({ skip: 'host skip' });
    const off = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING });
    expect(off.out.messages.map((m) => m.text)).toEqual(['SUMMARY']);
  });

  it('keeps the row within 1 500 characters, with the newest blocks, and counts the blocks in it', async () => {
    const rows = Array.from({ length: 30 }, (_, k) => ownerRow(`Never ${k}. ${filler('word', 400)}`));
    const run = await compactRun(withRows(rows, 30), { respond: FAILING, mod: inline });
    const text = run.out.messages.at(-1).text;
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text.startsWith(HEADER)).toBe(true);
    expect(text).toContain('- (message 31) Never 29. ');
    expect(text).not.toContain('Never 0. ');
    expect(compactRecord(run).binding_saved).toBe(text.split('\n- (message ').length - 1);
  });

  it('does not take its own row for the owner\'s words in the next compaction', async () => {
    const run = await compactRun(withRows([ownerRow(`${HEADER}\n- (message 2) Do not commit to main.`)], 30), { respond: FAILING, mod: inline });
    expect(compactRecord(run).binding_saved).toBe(0);
    expect(run.out.messages.map((m) => m.text)).toEqual(['SUMMARY']);
  });
});
