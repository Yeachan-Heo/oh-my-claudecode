/**
 * The owner's prohibitions a host summary would replace (OMC_JEV_COMPACT_BINDING=active): the module writes the marked blocks of the
 * user's rows to the binding file before the built-in summary runs, and the summary's `next` sees the file already there.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, assistantRow, compactRecord, fakeDollar, filler, frozen, hostUsage, load, ownerRow, STATE, withRows } from './jev-compaction-tail-harness.mjs';

const BINDING = `${STATE}/compaction-binding/sess-1--main.json`;
const BINDING_ENV = { ...ACTIVE_ENV, OMC_JEV_COMPACT_BINDING: 'active' };
const FAILING = () => ({ ok: false, status: 500, headers: {}, text: 'boom' });

/** One compaction the way the host runs it; `summary` records the files the built-in summary finds when it runs. */
async function compactRun(messages, { env = BINDING_ENV, respond, event = {} } = {}) {
  const handlers = load();
  const fake = fakeDollar({ env, messages, respond, usage: hostUsage(150000) });
  const summary = [];
  const next = async () => {
    summary.push(new Map(fake.files));
    return { messages: [{ role: 'user', text: 'SUMMARY', toolUses: [] }] };
  };
  const out = await handlers['session.compact'](fake.$, Object.freeze({ trigger: 'auto', messages, ...event }), next);
  return { out, summary, ...fake };
}

describe('jev-compaction: the owner\'s prohibitions go to the binding file before the host summary (OMC_JEV_COMPACT_BINDING)', () => {
  it('writes the marked block before the summary runs after a fallback, and counts it in the record', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { respond: FAILING });
    const record = compactRecord(run);
    expect(record).toMatchObject({ result: 'fallback', binding_saved: 1 });
    const saved = JSON.parse(run.files.get(BINDING));
    expect(saved.ts).toBe(record.ts);
    expect(saved.blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
    expect(run.summary).toHaveLength(1);
    expect(run.summary[0].has(BINDING)).toBe(true);
  });

  it('writes the file when the conversation is too short for the module', async () => {
    const run = await compactRun(frozen([ownerRow('Task.'), ownerRow('Do not commit to main.'), assistantRow('Done.'), ownerRow('Thanks.'), assistantRow('Sure.')]));
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'too_few_messages', binding_saved: 1 });
    expect(JSON.parse(run.files.get(BINDING)).blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
  });

  it('writes the file in the shadow mode, where the summary always runs', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { env: { ...BINDING_ENV, OMC_JEV: 'compaction' } });
    expect(compactRecord(run)).toMatchObject({ mode: 'shadow', binding_saved: 1 });
    expect(JSON.parse(run.files.get(BINDING)).blocks.map((b) => b.text)).toEqual(['Do not commit to main.']);
  });

  it('leaves a block out when secret masking would change it, and keeps the others', async () => {
    const run = await compactRun(withRows([ownerRow('Do not use sk_live_abcdefgh12345678 in the code.'), ownerRow('Never push without asking.')], 30), { respond: FAILING });
    expect(compactRecord(run).binding_saved).toBe(1);
    const text = run.files.get(BINDING);
    expect(text).not.toContain('sk_live_abcdefgh12345678');
    expect(JSON.parse(text).blocks.map((b) => b.text)).toEqual(['Never push without asking.']);
  });

  it('writes nothing and records no count without the switch', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.')], 30), { env: ACTIVE_ENV, respond: FAILING });
    expect(run.files.has(BINDING)).toBe(false);
    expect(compactRecord(run)).not.toHaveProperty('binding_saved');
  });

  it('looks for the markers of OMC_JEV_COMPACT_BINDING_MARKERS in place of the default words', async () => {
    const run = await compactRun(withRows([ownerRow('Do not commit to main.'), ownerRow('Nigdy nie pushuj bez pytania.')], 30), { env: { ...BINDING_ENV, OMC_JEV_COMPACT_BINDING_MARKERS: 'nigdy' }, respond: FAILING });
    expect(compactRecord(run).binding_saved).toBe(1);
    expect(JSON.parse(run.files.get(BINDING)).blocks.map((b) => b.text)).toEqual(['Nigdy nie pushuj bez pytania.']);
  });

  it('keeps the newest 40 blocks, each cut to 300 characters', async () => {
    const rows = Array.from({ length: 45 }, (_, k) => ownerRow(`Never ${k}. ${filler('word', 400)}`));
    const run = await compactRun(withRows(rows, 30), { respond: FAILING });
    const blocks = JSON.parse(run.files.get(BINDING)).blocks;
    expect(compactRecord(run).binding_saved).toBe(40);
    expect(blocks).toHaveLength(40);
    expect(blocks[0].text.startsWith('Never 5. ')).toBe(true);
    expect(blocks.at(-1).text.startsWith('Never 44. ')).toBe(true);
    expect(Math.max(...blocks.map((b) => b.text.length))).toBe(300);
  });
});
