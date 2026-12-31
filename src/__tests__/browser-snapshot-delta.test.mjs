// Snapshot memory (scripts/lib/browser-snapshot-delta.mjs) and its use by the relay (scripts/lib/browser-relay.mjs).
// The snapshots are written in the format of chrome-devtools-mcp 1.17.0 (TextSnapshot.js, SnapshotFormatter.js): a heading, then one
// node per line, uid `<snapshotId>_<n>`, two spaces per depth. No browser runs: the relay gets a fake server with a stdin that
// records what it receives.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { relayStdio } from '../../scripts/lib/browser-relay.mjs';
import { createSnapshotMemory } from '../../scripts/lib/browser-snapshot-delta.mjs';

const HEADING = '## Latest page snapshot';
const ROWS = Array.from({ length: 14 }, (_, index) => ({ depth: 1, text: `link "item ${index}"` }));

// The text of a read in snapshot `id`: the root (RootWebArea with its address) and one node per row, uids `<id>_<n>`.
function snapshotText(id, rows = ROWS, url = 'https://shop.test/') {
  const lines = [`uid=${id}_0 RootWebArea "Shop" url="${url}"`];
  rows.forEach((row, index) => lines.push(`${'  '.repeat(row.depth)}uid=${id}_${index + 1} ${row.text}`));
  return [HEADING, ...lines].join('\n');
}

// The same rows with the item at `index` renamed.
const renamed = (index, text) => ROWS.map((row, i) => (i === index ? { depth: 1, text } : row));

const read = (memory, text, { pageId = 1, variant = 'default', full = false } = {}) => memory.apply({ pageId, variant, text, full });

const call = (id, args, name = 'click') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

describe('createSnapshotMemory: reads of a page', () => {
  it('sends the first read whole, with its number', () => {
    const memory = createSnapshotMemory();
    const text = snapshotText(1);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #1 of page 1.`);
  });

  it('says so when nothing changed, and names the number of the read it matches', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    expect(read(memory, snapshotText(2))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1.`);
  });

  it('lists only the lines that changed after a small change', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    expect(read(memory, snapshotText(2, renamed(4, 'link "item 4 new"')))).toBe([
      HEADING,
      'Snapshot #2 of page 1, changed since snapshot #1 (- removed, + added):',
      '-   uid=1_5 link "item 4"',
      '+   uid=2_5 link "item 4 new"',
    ].join('\n'));
  });

  it('sends the whole section after a big change', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    const rows = ROWS.map((row, i) => (i < 10 ? { depth: 1, text: `link "new ${i}"` } : row));
    const text = snapshotText(2, rows);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section for another address', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    const text = snapshotText(2, ROWS, 'https://other.test/');
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section when the root has no address', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    const text = snapshotText(2).replace(' url="https://shop.test/"', '');
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('ignores the fragment of the address', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1, ROWS, 'https://shop.test/#top'));
    expect(read(memory, snapshotText(2, ROWS, 'https://shop.test/#bottom'))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1.`);
  });

  it('sends the whole section when full is asked, even if nothing changed', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    const text = snapshotText(2);
    expect(read(memory, text, { full: true })).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section when the comparison would be over 4 000 000 pairs of lines', () => {
    const memory = createSnapshotMemory();
    const rows = Array.from({ length: 2100 }, (_, index) => ({ depth: 1, text: `link "row ${index}"` }));
    read(memory, snapshotText(1, rows));
    // Two changed lines, at the start and at the end: nothing is trimmed, and 2100 x 2100 pairs are over the limit.
    const changed = rows.map((row, i) => (i === 0 || i === 2099 ? { depth: 1, text: `${row.text} new` } : row));
    const text = snapshotText(2, changed);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends a section of an unknown shape unchanged, and drops the memory of its page', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    const odd = `${snapshotText(2)}\nNote: something new`;
    expect(read(memory, odd)).toBe(odd);
    // The memory is gone: the next read is a first read again, with the next number.
    const next = snapshotText(3);
    expect(read(memory, next)).toBe(`${next}\nSnapshot #2 of page 1.`);
  });

  it('keeps the text outside the section as it is', () => {
    const memory = createSnapshotMemory();
    const text = `${snapshotText(1)}\n## Other section\nkept`;
    expect(read(memory, text)).toBe(`${snapshotText(1)}\nSnapshot #1 of page 1.\n## Other section\nkept`);
  });

  it('returns text without a snapshot section as it is', () => {
    const memory = createSnapshotMemory();
    expect(read(memory, 'Clicked the button.')).toBe('Clicked the button.');
  });

  it('keeps pages apart', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    expect(read(memory, snapshotText(2), { pageId: 2 })).toBe(`${snapshotText(2)}\nSnapshot #2 of page 2.`);
    expect(read(memory, snapshotText(3))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1.`);
  });

  it('keeps the verbose and the default views apart', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1), { variant: 'verbose' });
    expect(read(memory, snapshotText(2))).toBe(`${snapshotText(2)}\nSnapshot #2 of page 1.`);
  });
});

describe('createSnapshotMemory: uids of the calls', () => {
  it('sends a uid that still names its element as the uid of the latest snapshot', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    read(memory, snapshotText(2, renamed(4, 'link "item 4 new"')));
    const prepared = memory.prepareCall(call(7, { pageId: 1, uid: '1_3' }));
    expect(prepared.refusal).toBeNull();
    expect(prepared.message.params.arguments).toEqual({ pageId: 1, uid: '2_3' });
  });

  it('refuses a uid of an element that changed, and says what to do', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    read(memory, snapshotText(2, renamed(4, 'link "item 4 new"')));
    const prepared = memory.prepareCall(call(7, { pageId: 1, uid: '1_5' }));
    expect(prepared.refusal).toContain('uid 1_5 does not name an element of page 1 any more');
    expect(prepared.read).toBeNull();
  });

  it('passes a uid it never saw, and the uid of the new snapshot, unchanged', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    read(memory, snapshotText(2, renamed(4, 'link "item 4 new"')));
    const unseen = call(7, { pageId: 1, uid: '9_9' });
    expect(memory.prepareCall(unseen).message).toBe(unseen);
    const fresh = call(8, { pageId: 1, uid: '2_5' });
    expect(memory.prepareCall(fresh).message).toBe(fresh);
  });

  it('refuses both uids of two equal lines that changed, and gives the one that is left its new uid', () => {
    const memory = createSnapshotMemory();
    const twoDeletes = [{ depth: 1, text: 'button "Delete"' }, { depth: 1, text: 'button "Delete"' }, ...ROWS.slice(0, 12)];
    const oneDelete = [{ depth: 1, text: 'button "Delete"' }, ...ROWS.slice(0, 12)];
    read(memory, snapshotText(1, twoDeletes));
    expect(read(memory, snapshotText(2, oneDelete))).toBe([
      HEADING,
      'Snapshot #2 of page 1, changed since snapshot #1 (- removed, + added):',
      '-   uid=1_1 button "Delete"',
      '-   uid=1_2 button "Delete"',
      '+   uid=2_1 button "Delete"',
    ].join('\n'));
    expect(memory.prepareCall(call(7, { pageId: 1, uid: '1_1' })).refusal).not.toBeNull();
    expect(memory.prepareCall(call(8, { pageId: 1, uid: '1_2' })).refusal).not.toBeNull();
    expect(memory.prepareCall(call(9, { pageId: 1, uid: '2_1' })).refusal).toBeNull();
  });

  it('translates the uids of fill_form elements, from_uid and to_uid, and of evaluate_script args', () => {
    const memory = createSnapshotMemory();
    read(memory, snapshotText(1));
    read(memory, snapshotText(2, renamed(4, 'link "item 4 new"')));
    const drag = memory.prepareCall(call(7, { pageId: 1, from_uid: '1_3', to_uid: '1_4' }, 'drag'));
    expect(drag.message.params.arguments).toEqual({ pageId: 1, from_uid: '2_3', to_uid: '2_4' });
    const form = memory.prepareCall(call(8, { pageId: 1, elements: [{ uid: '1_3', value: 'a' }] }, 'fill_form'));
    expect(form.message.params.arguments).toEqual({ pageId: 1, elements: [{ uid: '2_3', value: 'a' }] });
    const script = memory.prepareCall(call(9, { pageId: 1, function: '() => 1', args: ['1_3'] }, 'evaluate_script'));
    expect(script.message.params.arguments).toEqual({ pageId: 1, function: '() => 1', args: ['2_3'] });
  });

  it('takes the full flag out of the arguments and reads it as a request', () => {
    const memory = createSnapshotMemory();
    const prepared = memory.prepareCall(call(7, { pageId: 1, full: true }, 'take_snapshot'));
    expect(prepared.message.params.arguments).toEqual({ pageId: 1 });
    expect(prepared.read).toEqual({ pageId: 1, variant: 'default', full: true });
  });

  it('shapes the answer of a read, and leaves an error answer as it is', () => {
    const memory = createSnapshotMemory();
    const prepared = memory.prepareCall(call(7, { pageId: 1 }, 'take_snapshot'));
    const answer = { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: snapshotText(1) }] } };
    expect(memory.answer(prepared.read, answer).result.content[0].text).toBe(`${snapshotText(1)}\nSnapshot #1 of page 1.`);
    const failed = { jsonrpc: '2.0', id: 8, result: { isError: true, content: [{ type: 'text', text: snapshotText(1) }] } };
    expect(memory.answer(prepared.read, failed)).toBe(failed);
  });
});

// A fake server: its stdin records what the relay writes, and its stdout is written by the test.
function relayHarness(snapshots) {
  const server = new EventEmitter();
  server.sent = [];
  server.stdin = { write: (text) => server.sent.push(text), end() {}, on() {} };
  server.stdout = new PassThrough();
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  output.setEncoding('utf8');
  output.on('data', (chunk) => received.push(chunk));
  relayStdio({ server, input, output, snapshots });
  return { server, input, received };
}

// Lets the streams deliver what was written to them.
async function flush() {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const answerLine = (id, text) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });

describe('relay with the snapshot memory', () => {
  const take = (id, args) => JSON.stringify(call(id, args, 'take_snapshot'));

  it('passes every message unchanged when the memory is off', async () => {
    const harness = relayHarness(null);
    const request = take(1, { pageId: 1, full: true });
    harness.input.write(`${request}\n`);
    await flush();
    expect(harness.server.sent).toEqual([`${request}\n`]);
    const answer = answerLine(1, snapshotText(1));
    harness.server.stdout.write(`${answer}\n`);
    await flush();
    expect(harness.received.join('')).toBe(`${answer}\n`);
  });

  it('shapes the reads, and refuses a stale uid without sending it to the server', async () => {
    const harness = relayHarness(createSnapshotMemory());
    harness.input.write(`${take(1, { pageId: 1, full: true })}\n`);
    await flush();
    expect(JSON.parse(harness.server.sent[0]).params.arguments).toEqual({ pageId: 1 });
    harness.server.stdout.write(`${answerLine(1, snapshotText(1))}\n`);
    await flush();
    expect(JSON.parse(harness.received.join('').trim()).result.content[0].text).toBe(`${snapshotText(1)}\nSnapshot #1 of page 1.`);

    harness.input.write(`${take(2, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(2, snapshotText(2, renamed(4, 'link "item 4 new"')))}\n`);
    await flush();
    expect(harness.server.sent).toHaveLength(2);

    harness.input.write(`${JSON.stringify(call(3, { pageId: 1, uid: '1_5' }))}\n`);
    await flush();
    expect(harness.server.sent).toHaveLength(2);
    const refusal = JSON.parse(harness.received.join('').trim().split('\n').at(-1));
    expect(refusal).toMatchObject({ id: 3, result: { isError: true } });
    expect(refusal.result.content[0].text).toContain('uid 1_5 does not name an element of page 1 any more');
  });
});
