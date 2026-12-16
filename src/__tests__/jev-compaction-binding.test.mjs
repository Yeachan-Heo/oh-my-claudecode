/**
 * Tests for the binding of the user's own blocks in hooks/jev-compaction.mjs (OMC_JEV_COMPACT_BINDING=active): a block of the user's words that carries a binding
 * marker stays word for word, whatever Jev would answer, and it is never sent to Jev. Without the switch the same blocks move to files as before.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, CASCADE, compactOnce, compactRecord, filler, hostUsage, para, ownerRow, textsOf, withRows } from './jev-compaction-tail-harness.mjs';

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
