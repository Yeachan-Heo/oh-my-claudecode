/* global setImmediate */
// Snapshot memory (scripts/lib/browser-snapshot-delta.mjs) and its use by the relay (scripts/lib/browser-relay.mjs).
// The snapshots are written in the format of chrome-devtools-mcp 1.17.0 (TextSnapshot.js, SnapshotFormatter.js): a heading, the root,
// then one node per line, two spaces per depth. A node keeps its uid from one snapshot to the next while it stays on the page, so the
// fixtures give each node its uid by hand. No browser runs: the relay gets a fake server with a stdin that records what it receives.
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { relayStdio } from '../../scripts/lib/browser-relay.mjs';
import { createSnapshotMemory } from '../../scripts/lib/browser-snapshot-delta.mjs';

const HEADING = '## Latest page snapshot';
const HINT = 'take_snapshot with full: true gives the whole page, because after a compaction or in another agent the reader may not have seen it.';
const rootWithUrl = (url) => `uid=1_0 RootWebArea "Shop" url="${url}"`;
const ROOT = rootWithUrl('https://shop.test/');

// A node: its uid and its text, at depth 1 unless another depth is given.
const line = (uid, text, depth = 1) => `${'  '.repeat(depth)}uid=${uid} ${text}`;
// A snapshot: the heading, the root with `root`, and the given lines.
const snapWith = (root, ...lines) => [HEADING, root, ...lines].join('\n');
const snap = (...lines) => snapWith(ROOT, ...lines);
// Fourteen links with the uids 1_1 to 1_14.
const ITEMS = Array.from({ length: 14 }, (_, index) => line(`1_${index + 1}`, `link "item ${index}"`));
// The links with the one at `index` replaced by `replacement`.
const withItem = (index, replacement) => ITEMS.map((item, i) => (i === index ? replacement : item));
// Thirty unchanged links, so that a few changed lines stay under half the bytes of the section.
const PAD = Array.from({ length: 30 }, (_, index) => line(`3_${index + 1}`, `link "pad ${index}"`));
// Thirty more of them, for the reads whose changes are long.
const MORE_PAD = Array.from({ length: 30 }, (_, index) => line(`4_${index + 1}`, `link "more ${index}"`));
// The header of a change, after the snapshot number `number` of a page that was read as `since`.
const changed = (number, since) => `Snapshot #${number} of page 1, changed since snapshot #${since} (- removed, + added). ${HINT}`;

const read = (memory, text, { pageId = 1, variant = 'default', full = false } = {}) => memory.apply({ pageId, variant, text, full });
const call = (id, args, name = 'click') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

describe('createSnapshotMemory: reads of a page', () => {
  it('sends the first read whole, with its number', () => {
    const memory = createSnapshotMemory();
    const text = snap(...ITEMS);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #1 of page 1.`);
  });

  it('says that nothing changed, names the read it matches, and says how to get the whole page', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    expect(read(memory, snap(...ITEMS))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1. ${HINT}`);
  });

  it('says No change for two equal buttons on an unchanged page, because each has its own uid', () => {
    const memory = createSnapshotMemory();
    const buttons = [line('1_20', 'button "Delete"'), line('1_21', 'button "Delete"')];
    read(memory, snap(...buttons));
    expect(read(memory, snap(...buttons))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1. ${HINT}`);
  });

  it('lists only the changed node, with its unchanged ancestor before it as context', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    expect(read(memory, snap(...withItem(4, line('1_5', 'link "item 4 new"'))))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_5 link "item 4"',
      '+   uid=1_5 link "item 4 new"',
    ].join('\n'));
  });

  it('writes the changes under two parents in the order of the tree, each parent above its own changes', () => {
    const memory = createSnapshotMemory();
    const group = (uid, name, button) => [line(uid, `group "${name}"`), line(button, 'button "Delete"', 2)];
    read(memory, snap(...group('2_1', 'Alice', '2_2'), ...group('2_3', 'Bob', '2_4'), ...PAD));
    expect(read(memory, snap(...group('2_1', 'Alice', '2_7'), ...group('2_3', 'Bob', '2_8'), ...PAD))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      `  ${line('2_1', 'group "Alice"')}`,
      `- ${line('2_2', 'button "Delete"', 2)}`,
      `+ ${line('2_7', 'button "Delete"', 2)}`,
      `  ${line('2_3', 'group "Bob"')}`,
      `- ${line('2_4', 'button "Delete"', 2)}`,
      `+ ${line('2_8', 'button "Delete"', 2)}`,
    ].join('\n'));
  });

  it('writes a changed parent again with its sign, so each change stands under its own parent', () => {
    const memory = createSnapshotMemory();
    const alice = line('2_1', 'group "Alice"');
    const sText = line('2_2', 'StaticText "a"', 2);
    const bob = line('2_4', 'group "Bob"');
    const bobButton = line('2_5', 'button "Delete"', 2);
    read(memory, snap(alice, sText, line('2_3', 'button "Delete"', 2), bob, bobButton, ...PAD));
    expect(read(memory, snap(
      line('2_1', 'group "Alice (edited)"'),
      sText,
      line('2_9', 'button "Delete"', 2),
      line('2_4', 'group "Bob (edited)"'),
      bobButton,
      ...PAD,
    ))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      `- ${alice}`,
      `+ ${line('2_1', 'group "Alice (edited)"')}`,
      `- ${line('2_3', 'button "Delete"', 2)}`,
      `- ${bob}`,
      `+ ${line('2_1', 'group "Alice (edited)"')}`,
      `+ ${line('2_9', 'button "Delete"', 2)}`,
      `+ ${line('2_4', 'group "Bob (edited)"')}`,
    ].join('\n'));
  });

  it('writes an ancestor again when the changes come back to its branch', () => {
    const memory = createSnapshotMemory();
    const alice = line('1_1', 'group "Alice"');
    const a = line('1_2', 'link "a"', 2);
    const b = line('1_3', 'group "B"');
    const a2 = line('1_4', 'link "a2"', 2);
    read(memory, snap(alice, a, b, ...PAD));
    expect(read(memory, snap(alice, a2, ...PAD))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      `  ${alice}`,
      `- ${a}`,
      `- ${b}`,
      `  ${alice}`,
      `+ ${a2}`,
    ].join('\n'));
  });

  it('writes a subtree that moved under another parent with a changed node under it, each under its own parents', () => {
    const memory = createSnapshotMemory();
    const alice = line('1_1', 'group "Alice"');
    const s = line('1_2', 'group "S"', 2);
    const x1 = line('1_3', 'link "x1"', 3);
    const y = line('1_4', 'link "y"', 4);
    const x2 = line('1_5', 'link "x2"', 3);
    const bob = line('1_6', 'group "Bob"');
    const y2 = line('1_7', 'link "y new"', 4);
    read(memory, snap(alice, s, x1, y, x2, ...PAD, ...MORE_PAD));
    expect(read(memory, snap(alice, bob, s, x1, y2, x2, ...PAD, ...MORE_PAD))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      `  ${alice}`,
      `- ${s}`,
      `+ ${bob}`,
      `+ ${s}`,
      `  ${alice}`,
      `- ${s}`,
      `  ${x1}`,
      `- ${y}`,
      `+ ${bob}`,
      `+ ${s}`,
      `  ${x1}`,
      `+ ${y2}`,
    ].join('\n'));
  });

  it('shows a node that moved under another parent as removed under the old one and added under the new one', () => {
    const memory = createSnapshotMemory();
    const alice = line('1_1', 'group "Alice"');
    const bob = line('1_3', 'group "Bob"');
    const link9 = line('1_9', 'link "x"', 2);
    read(memory, snap(alice, link9, bob, ...PAD));
    expect(read(memory, snap(alice, bob, link9, ...PAD))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      `  ${alice}`,
      `- ${link9}`,
      `  ${bob}`,
      `+ ${link9}`,
    ].join('\n'));
  });

  it('shows a node that came back with a new uid and the same text as removed and added', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    expect(read(memory, snap(...withItem(4, line('1_20', 'link "item 4"'))))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_5 link "item 4"',
      '+   uid=1_20 link "item 4"',
    ].join('\n'));
  });

  it('names the read before each change by its number, read after read', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    expect(read(memory, snap(...withItem(4, line('1_5', 'link "item 4 b"'))))).toContain(changed(2, 1));
    expect(read(memory, snap(...withItem(4, line('1_5', 'link "item 4 c"'))))).toContain(changed(3, 2));
    expect(read(memory, snap(...withItem(4, line('1_5', 'link "item 4 c"'))))).toBe(`${HEADING}\nNo change on page 1 since snapshot #3. ${HINT}`);
  });

  it('keeps the rest of a value that runs over several lines with its node', () => {
    const memory = createSnapshotMemory();
    const page = (second) => snap(...ITEMS.slice(0, 6), `  uid=1_30 textbox "first`, `${second}"`, ...ITEMS.slice(6));
    read(memory, page('second'));
    expect(read(memory, page('third'))).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_30 textbox "first',
      'second"',
      '+   uid=1_30 textbox "first',
      'third"',
    ].join('\n'));
  });

  it('ends a section only at a heading of the server, so a value may hold other ## lines', () => {
    const memory = createSnapshotMemory();
    const text = [HEADING, ROOT, line('1_30', 'textbox "a'), '## Notes', 'b"', '## Network requests', 'none'].join('\n');
    expect(read(memory, text)).toBe([HEADING, ROOT, line('1_30', 'textbox "a'), '## Notes', 'b"', 'Snapshot #1 of page 1.', '## Network requests', 'none'].join('\n'));
  });

  it('sends the whole section after a big change', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const text = snap(...ITEMS.map((item, i) => (i < 10 ? line(`1_${i + 21}`, `link "new ${i}"`) : item)));
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section for another address', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const text = snapWith(rootWithUrl('https://other.test/'), ...ITEMS);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section when the root has no address', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const text = snapWith('uid=1_0 RootWebArea "Shop"', ...ITEMS);
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('ignores the fragment of the address', () => {
    const memory = createSnapshotMemory();
    read(memory, snapWith(rootWithUrl('https://shop.test/#top'), ...ITEMS));
    expect(read(memory, snapWith(rootWithUrl('https://shop.test/#bottom'), ...ITEMS))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1. ${HINT}`);
  });

  it('sends the whole section when full is asked, even if nothing changed', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const text = snap(...ITEMS);
    expect(read(memory, text, { full: true })).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends the whole section when the comparison would be over 4 000 000 pairs of lines', () => {
    const memory = createSnapshotMemory();
    const rows = Array.from({ length: 2100 }, (_, index) => line(`1_${index + 1}`, `link "row ${index}"`));
    read(memory, snap(...rows));
    // The first and the last row changed, so nothing is trimmed: 2100 x 2100 pairs are over the limit.
    const text = snap(...rows.map((row, i) => (i === 0 || i === 2099 ? `${row} new` : row)));
    expect(read(memory, text)).toBe(`${text}\nSnapshot #2 of page 1.`);
  });

  it('sends a section of an unknown shape unchanged, and drops the memory of its page', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    // An odd indentation is not a node: the section is not read.
    const odd = snap(...ITEMS, '   uid=1_99 link "odd"');
    expect(read(memory, odd)).toBe(odd);
    // The memory is gone: the next read is a first read again, with the next number.
    const next = snap(...ITEMS);
    expect(read(memory, next)).toBe(`${next}\nSnapshot #2 of page 1.`);
  });

  it('keeps the text after the section as it is', () => {
    const memory = createSnapshotMemory();
    const text = `${snap(...ITEMS)}\n## Network requests\nkept`;
    expect(read(memory, text)).toBe(`${snap(...ITEMS)}\nSnapshot #1 of page 1.\n## Network requests\nkept`);
  });

  it('returns text without a snapshot section as it is', () => {
    const memory = createSnapshotMemory();
    expect(read(memory, 'Clicked the button.')).toBe('Clicked the button.');
  });

  it('keeps pages apart', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    expect(read(memory, snap(...ITEMS), { pageId: 2 })).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 2.`);
    expect(read(memory, snap(...ITEMS))).toBe(`${HEADING}\nNo change on page 1 since snapshot #1. ${HINT}`);
  });

  it('keeps the verbose and the default views apart', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS), { variant: 'verbose' });
    expect(read(memory, snap(...ITEMS))).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 1.`);
  });

  it('drops the memory of a page when its close_page is sent', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    memory.prepareCall(call(7, { pageId: 1 }, 'close_page'));
    expect(read(memory, snap(...ITEMS))).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 1.`);
  });
});

describe('createSnapshotMemory: calls and tools', () => {
  it('sends the uids of the calls unchanged, the server decides which of them still name an element', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    read(memory, snap(...withItem(4, line('1_20', 'link "item 4 new"'))));
    const stale = call(7, { pageId: 1, uid: '1_5' });
    expect(memory.prepareCall(stale).message).toBe(stale);
    const fresh = call(8, { pageId: 1, uid: '1_20' });
    expect(memory.prepareCall(fresh).message).toBe(fresh);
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
    const answer = { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: snap(...ITEMS) }] } };
    expect(memory.answer(prepared.read, answer).result.content[0].text).toBe(`${snap(...ITEMS)}\nSnapshot #1 of page 1.`);
    const failed = { jsonrpc: '2.0', id: 8, result: { isError: true, content: [{ type: 'text', text: snap(...ITEMS) }] } };
    expect(memory.answer(prepared.read, failed)).toBe(failed);
  });

  it('keeps the text before the heading of a click answer, in the whole, the no-change and the changed reads', () => {
    const memory = createSnapshotMemory();
    const before = 'Clicked uid 1_5.';
    const clicked = (id, text) => {
      const prepared = memory.prepareCall(call(id, { pageId: 1, uid: '1_5', includeSnapshot: true }));
      const answer = { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `${before}\n${text}` }] } };
      return memory.answer(prepared.read, answer).result.content[0].text;
    };
    expect(clicked(7, snap(...ITEMS))).toBe([before, snap(...ITEMS), 'Snapshot #1 of page 1.'].join('\n'));
    expect(clicked(8, snap(...ITEMS))).toBe([before, HEADING, `No change on page 1 since snapshot #1. ${HINT}`].join('\n'));
    expect(clicked(9, snap(...withItem(4, line('1_20', 'link "item 4 new"'))))).toBe([
      before,
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_5 link "item 4"',
      '+   uid=1_20 link "item 4 new"',
    ].join('\n'));
  });

  it('sends a response with two snapshot headings as it is, and the next read of its page is whole', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const twice = [snap(...ITEMS), 'between', snap(...ITEMS)].join('\n');
    expect(read(memory, twice)).toBe(twice);
    expect(read(memory, snap(...ITEMS))).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 1.`);
  });

  it('sends an answer with two snapshot blocks as it is, and drops the memory of its page', () => {
    const memory = createSnapshotMemory();
    read(memory, snap(...ITEMS));
    const prepared = memory.prepareCall(call(7, { pageId: 1 }, 'click'));
    const answer = { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: snap(...ITEMS) }, { type: 'text', text: snap(...ITEMS) }] } };
    expect(memory.answer(prepared.read, answer)).toBe(answer);
    expect(read(memory, snap(...ITEMS))).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 1.`);
  });

  it('adds full to the schema of take_snapshot only', () => {
    const memory = createSnapshotMemory();
    const click = { name: 'click', inputSchema: { type: 'object', properties: { uid: { type: 'string' } } } };
    const result = { tools: [{ name: 'take_snapshot', inputSchema: { type: 'object', properties: { verbose: { type: 'boolean' } } } }, click] };
    const described = memory.describeTools(result);
    expect(Object.keys(described.tools[0].inputSchema.properties)).toEqual(['verbose', 'full']);
    expect(described.tools[0].inputSchema.properties.full).toEqual({ type: 'boolean', description: expect.any(String) });
    expect(described.tools[1]).toBe(click);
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

// The messages the client received, in order.
const messages = (harness) => harness.received.join('').split('\n').filter((text) => text !== '').map((text) => JSON.parse(text));

const answerLine = (id, text) => JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });

describe('relay with the snapshot memory', () => {
  const take = (id, args) => JSON.stringify(call(id, args, 'take_snapshot'));

  it('passes every message unchanged when the memory is off', async () => {
    const harness = relayHarness(null);
    const request = take(1, { pageId: 1, full: true });
    harness.input.write(`${request}\n`);
    await flush();
    expect(harness.server.sent).toEqual([`${request}\n`]);
    const answer = answerLine(1, snap(...ITEMS));
    harness.server.stdout.write(`${answer}\n`);
    await flush();
    expect(harness.received.join('')).toBe(`${answer}\n`);
  });

  it('describes full in tools/list only when the memory is on', async () => {
    const tools = [
      { name: 'take_snapshot', inputSchema: { type: 'object', properties: { verbose: { type: 'boolean' } } } },
      { name: 'click', inputSchema: { type: 'object', properties: { uid: { type: 'string' } } } },
    ];
    const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const answer = JSON.stringify({ jsonrpc: '2.0', id: 2, result: { tools } });

    const off = relayHarness(null);
    off.input.write(`${list}\n`);
    await flush();
    off.server.stdout.write(`${answer}\n`);
    await flush();
    expect(off.received.join('')).toBe(`${answer}\n`);

    const on = relayHarness(createSnapshotMemory());
    on.input.write(`${list}\n`);
    await flush();
    on.server.stdout.write(`${answer}\n`);
    await flush();
    const [described] = messages(on);
    expect(Object.keys(described.result.tools[0].inputSchema.properties)).toEqual(['verbose', 'full']);
    expect(described.result.tools[1]).toEqual(tools[1]);
  });

  it('shapes the reads, takes full out of the call, and sends the uids of the calls unchanged', async () => {
    const harness = relayHarness(createSnapshotMemory());
    harness.input.write(`${take(1, { pageId: 1, full: true })}\n`);
    await flush();
    expect(JSON.parse(harness.server.sent[0]).params.arguments).toEqual({ pageId: 1 });
    harness.server.stdout.write(`${answerLine(1, snap(...ITEMS))}\n`);
    await flush();
    expect(messages(harness).at(-1).result.content[0].text).toBe(`${snap(...ITEMS)}\nSnapshot #1 of page 1.`);

    harness.input.write(`${take(2, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(2, snap(...withItem(4, line('1_20', 'link "item 4 new"'))))}\n`);
    await flush();
    expect(messages(harness).at(-1).result.content[0].text).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_5 link "item 4"',
      '+   uid=1_20 link "item 4 new"',
    ].join('\n'));

    harness.input.write(`${JSON.stringify(call(3, { pageId: 1, uid: '1_5' }))}\n`);
    await flush();
    expect(harness.server.sent).toHaveLength(3);
    expect(JSON.parse(harness.server.sent[2]).params.arguments).toEqual({ pageId: 1, uid: '1_5' });
  });

  it('whole again after the close_page of its page', async () => {
    const harness = relayHarness(createSnapshotMemory());
    harness.input.write(`${take(1, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(1, snap(...ITEMS))}\n`);
    await flush();
    harness.input.write(`${JSON.stringify(call(4, { pageId: 1 }, 'close_page'))}\n`);
    await flush();
    harness.input.write(`${take(2, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(2, snap(...ITEMS))}\n`);
    await flush();
    expect(messages(harness).at(-1).result.content[0].text).toBe(`${snap(...ITEMS)}\nSnapshot #2 of page 1.`);
  });

  it('does not keep a read that the client cancelled, so the next read is compared with the read before it', async () => {
    const harness = relayHarness(createSnapshotMemory());
    harness.input.write(`${take(1, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(1, snap(...ITEMS))}\n`);
    await flush();

    const changedText = snap(...withItem(4, line('1_20', 'link "item 4 new"')));
    harness.input.write(`${take(2, { pageId: 1 })}\n`);
    await flush();
    harness.input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(2, changedText)}\n`);
    await flush();
    // The cancelled answer goes to the client as the server wrote it.
    expect(messages(harness).at(-1).result.content[0].text).toBe(changedText);

    harness.input.write(`${take(3, { pageId: 1 })}\n`);
    await flush();
    harness.server.stdout.write(`${answerLine(3, changedText)}\n`);
    await flush();
    expect(messages(harness).at(-1).result.content[0].text).toBe([
      HEADING,
      changed(2, 1),
      `  ${ROOT}`,
      '-   uid=1_5 link "item 4"',
      '+   uid=1_20 link "item 4 new"',
    ].join('\n'));
  });
});
