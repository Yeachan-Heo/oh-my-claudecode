/**
 * Snapshot memory of the native Chrome relay (browser-relay.mjs), switched on by OMC_BROWSER_SNAPSHOT_DELTA=1.
 *
 * A read of a page (take_snapshot, or an action with includeSnapshot) answers with "## Latest page snapshot" and the tree of the
 * page: one node per line, each line led by `uid=<id>` and indented two spaces per depth. chrome-devtools-mcp 1.17.0 keeps the uid
 * of a node that stays on the page from one snapshot to the next (TextSnapshot.js, uniqueBackendNodeIdToMcpId), and gives a new uid
 * to a node that appears. So a uid the agent holds keeps naming its element while the element stays, and the server refuses it once
 * the element is gone. This module:
 *   - keeps, per page and view (verbose or not), the tree the agent was last given, and answers the next read with the changed
 *     lines only, or with "No change" when nothing changed. A node is the same node in two snapshots when its text is equal and its
 *     parent has the same uid: the uid, the depth and the rest of its line (a value that runs over several lines is part of its node).
 *     A node that moves under another parent is a `-` line where it was and a `+` line where it is; its uid is on both lines, so the
 *     element still exists;
 *   - writes the changes as one list in the order of the tree, and writes above each change its ancestors in the tree it comes from:
 *     an unchanged ancestor with two spaces in place of the sign, a changed one with its sign. An ancestor is written again when the
 *     changes have left its branch and come back to it, so each change stands under its own parent, not under the parent of the
 *     change before it;
 *   - adds `full` to the schema of take_snapshot in tools/list, and takes it out of the arguments of the calls.
 * The whole section is sent again when: the read is the first of its page and view, `full` is asked, the address differs or is
 * missing, the comparison would take more than COMPARE_LIMIT pairs of lines, or the changed lines are at least half the bytes of
 * the section. A section of an unknown shape is sent unchanged, and the memory of its page is dropped. A close_page drops the
 * memory of its page. A read that the client cancels is not kept: browser-relay.mjs forgets it.
 */
import { Buffer } from 'node:buffer';

export const SNAPSHOT_HEADING = '## Latest page snapshot';
// A node line: indentation, then `uid=<id>`. The rest of the line is the attributes, which start with a space or are empty.
const NODE_LINE = /^( *)uid=(\S+)/;
const FIRST_NODE_LINE = /^ *uid=/;
const ROOT_LINE = /^uid=\S+ RootWebArea/;
// The headings that the server writes after a snapshot section (McpResponse.js). A section ends at the first of them, so a value
// that runs over several lines may hold other `## ` lines.
const SECTION_END = new Set([
  SNAPSHOT_HEADING,
  '## Opened pages',
  '## Pages',
  '## Extension Pages',
  '## Extension Service Workers',
  '## Lighthouse audit results',
  '## Heap Snapshot Data',
  '## Extensions',
  '## Third-party developer tools',
  '## WebMCP tools',
  '## Network requests',
  '## Console messages',
  '## Console errors during this call',
]);
// The comparison of two snapshots is cut to this many pairs of lines once their common start and end are removed.
const COMPARE_LIMIT = 4_000_000;
// Said after every "No change" and every header of a change: after a compaction, or in another agent, the reader may not have seen the page.
const FULL_HINT = 'take_snapshot with full: true gives the whole page, because after a compaction or in another agent the reader may not have seen it.';
// The schema of `full` in tools/list, added to take_snapshot only.
const FULL_PROPERTY = { type: 'boolean', description: 'Give the whole page, not only the lines that changed since the last read of the page.' };

// The tree of the section that starts at line `heading`, or null when the section does not have the shape this module knows: the
// first node is the root (RootWebArea) at depth 0, the indentation is even, and each node is at most one depth below the node before
// it. A line without `uid=` belongs to the node before it, as the rest of a value that runs over several lines.
function readSection(lines, heading) {
  let end = heading + 1;
  while (end < lines.length && !SECTION_END.has(lines[end])) end += 1;
  let first = heading + 1;
  while (first < end && !FIRST_NODE_LINE.test(lines[first])) first += 1;
  if (first === end) return null;
  // first and last: the lines of a node, `parent`: the index in `spans` of its parent, or -1 for the root, `uid`: its uid.
  const spans = [];
  // The index in `spans` of the last node at each depth of the path to the current node.
  const path = [];
  for (let index = first; index < end; index += 1) {
    const line = lines[index];
    const match = NODE_LINE.exec(line);
    if (match === null) {
      if (line.trim() !== '') spans.at(-1).last = index;
      continue;
    }
    if (match[1].length % 2 !== 0) return null;
    const depth = match[1].length / 2;
    if (spans.length === 0 ? depth !== 0 : depth === 0 || depth > spans.at(-1).depth + 1) return null;
    spans.push({ depth, first: index, last: index, parent: depth === 0 ? -1 : path[depth - 1], uid: match[2] });
    path.length = depth;
    path.push(spans.length - 1);
  }
  const rootLine = lines[spans[0].first];
  if (!ROOT_LINE.test(rootLine)) return null;
  const address = / url="([^"]*)"/.exec(rootLine);
  // The address without its fragment; an empty one counts as missing.
  const url = address === null ? null : address[1].split('#')[0] || null;
  const nodes = spans.map((span) => {
    const text = lines.slice(span.first, span.last + 1).join('\n');
    // The key of a node is its text with the uid of its parent in front, so a node that moves under another parent has another key.
    // The fragment of the root's address does not count.
    const key = span.depth === 0 ? text.replace(/ url="([^"]*)"/, (_, value) => ` url="${value.split('#')[0]}"`) : `${spans[span.parent].uid}\n${text}`;
    return { depth: span.depth, parent: span.parent, text, key, uid: span.uid };
  });
  return { first, last: spans.at(-1).last, end, nodes, url };
}

// The difference of the tree the agent was given (`baseline`) and the new tree (`now`), as lines: the nodes that went (`-`) and came (`+`)
// in the order of the changes, each preceded by its ancestors that are not written above it already: an unchanged one with two spaces
// in place of the sign, a changed one with its sign. Null when the comparison is larger than COMPARE_LIMIT.
function compare(baseline, now) {
  const left = baseline.map((node) => node.key);
  const right = now.map((node) => node.key);
  let head = 0;
  while (head < left.length && head < right.length && left[head] === right[head]) head += 1;
  let leftEnd = left.length;
  let rightEnd = right.length;
  while (leftEnd > head && rightEnd > head && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd -= 1;
    rightEnd -= 1;
  }
  const rows = leftEnd - head;
  const cols = rightEnd - head;
  if (rows * cols > COMPARE_LIMIT) return null;
  // The nodes that stay: [index in baseline, index in now], in order.
  const pairs = [];
  for (let i = 0; i < head; i += 1) pairs.push([i, i]);
  const width = cols + 1;
  // table[i * width + j]: the longest common subsequence of left from row i and right from column j.
  const table = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i * width + j] = left[head + i] === right[head + j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (left[head + i] === right[head + j]) {
      pairs.push([head + i, head + j]);
      i += 1;
      j += 1;
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  for (let k = 0; k < left.length - leftEnd; k += 1) pairs.push([leftEnd + k, rightEnd + k]);
  const stays = new Map(pairs);
  const staysNow = new Set(stays.values());
  const changes = [];
  let a = 0;
  let b = 0;
  for (const [pa, pb] of pairs) {
    while (a < pa) changes.push({ sign: '-', tree: baseline, index: a++ });
    while (b < pb) changes.push({ sign: '+', tree: now, index: b++ });
    a = pa + 1;
    b = pb + 1;
  }
  while (a < baseline.length) changes.push({ sign: '-', tree: baseline, index: a++ });
  while (b < now.length) changes.push({ sign: '+', tree: now, index: b++ });
  // The uids of the path of the last line written: the ancestors of that line, top-down, and the line itself. Uids are compared, not
  // indexes, because the path may hold a node of the baseline (`-`) and the same node of `now` (`+`).
  let shown = [];
  const lines = [];
  for (const { sign, tree, index } of changes) {
    const chain = [];
    for (let parent = tree[index].parent; parent !== -1; parent = tree[parent].parent) chain.unshift(parent);
    // The ancestors that the last line written has above it already. The others are written now, so that each stands directly above
    // the changes under it.
    let shared = 0;
    while (shared < shown.length && shared < chain.length && shown[shared] === tree[chain[shared]].uid) shared += 1;
    for (const parent of chain.slice(shared)) {
      const kept = sign === '+' ? (staysNow.has(parent) ? parent : undefined) : stays.get(parent);
      lines.push(kept === undefined ? `${sign} ${tree[parent].text}` : `  ${now[kept].text}`);
    }
    lines.push(`${sign} ${tree[index].text}`);
    shown = [...chain.map((parent) => tree[parent].uid), tree[index].uid];
  }
  return lines;
}

// True when the lines of the delta are at least half the bytes of the whole section.
function tooLargeForDelta(deltaLines, nodes) {
  const deltaBytes = deltaLines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
  const fullBytes = nodes.reduce((sum, node) => sum + Buffer.byteLength(node.text) + 1, 0);
  return deltaBytes * 2 >= fullBytes;
}

export function createSnapshotMemory() {
  // pageId -> { views: variant -> { url, readNo, nodes: the tree the agent was given last } }
  const pages = new Map();
  let readCount = 0;

  const pageOf = (pageId) => {
    let page = pages.get(pageId);
    if (page === undefined) {
      page = { views: new Map() };
      pages.set(pageId, page);
    }
    return page;
  };

  // The text of the section, shaped for the agent: the lines before the tree stay in every answer.
  const applySection = (page, { pageId, variant, full }, lines, heading, section) => {
    const view = page.views.get(variant);
    const head = lines.slice(heading, section.first);
    const tail = lines.slice(section.last + 1, section.end);
    const after = lines.slice(section.end);
    const delta = !full && view !== undefined && section.url !== null && view.url === section.url
      ? compare(view.nodes, section.nodes)
      : null;
    if (delta !== null && delta.length === 0) {
      return [...lines.slice(0, heading), ...head, `No change on page ${pageId} since snapshot #${view.readNo}. ${FULL_HINT}`, ...tail, ...after]
        .join('\n');
    }
    if (delta !== null && !tooLargeForDelta(delta, section.nodes)) {
      readCount += 1;
      const number = readCount;
      page.views.set(variant, { url: section.url, readNo: number, nodes: section.nodes });
      const header = `Snapshot #${number} of page ${pageId}, changed since snapshot #${view.readNo} (- removed, + added). ${FULL_HINT}`;
      return [...lines.slice(0, heading), ...head, header, ...delta, ...tail, ...after].join('\n');
    }
    // The whole section, as the server wrote it.
    readCount += 1;
    const number = readCount;
    const body = lines.slice(heading, section.end);
    body.splice(section.last - heading + 1, 0, `Snapshot #${number} of page ${pageId}.`);
    page.views.set(variant, { url: section.url, readNo: number, nodes: section.nodes });
    return [...lines.slice(0, heading), ...body, ...after].join('\n');
  };

  // The text with its snapshot section shaped by the memory. Text without the section is returned as it is.
  const apply = ({ pageId, variant, text, full }) => {
    const lines = text.split('\n');
    const headings = [];
    lines.forEach((line, index) => {
      if (line === SNAPSHOT_HEADING) headings.push(index);
    });
    if (headings.length === 0) return text;
    const section = headings.length === 1 ? readSection(lines, headings[0]) : null;
    if (section === null) {
      pages.delete(pageId);
      return text;
    }
    return applySection(pageOf(pageId), { pageId, variant, full }, lines, headings[0], section);
  };

  // The arguments of a call to the server: `full` is taken out, because the server's schemas do not take it. `read` says which page
  // and view the call reads, or is null. A close_page drops the memory of its page.
  const prepareCall = (message) => {
    const params = message.params ?? {};
    const args = params.arguments;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return { message, read: null };
    const pageId = Number.isInteger(args.pageId) ? args.pageId : null;
    if (params.name === 'close_page' && pageId !== null) pages.delete(pageId);
    const read = pageId === null ? null : { pageId, variant: args.verbose === true ? 'verbose' : 'default', full: args.full === true };
    if (!Object.hasOwn(args, 'full')) return { message, read };
    const next = { ...args };
    delete next.full;
    return { message: { ...message, params: { ...params, arguments: next } }, read };
  };

  // The answer of a call that read a page: its snapshot section is shaped. Any other answer is returned as it is.
  const answer = (read, message) => {
    const result = message.result;
    if (result === null || typeof result !== 'object' || result.isError === true || !Array.isArray(result.content)) return message;
    const blocks = [];
    result.content.forEach((block, index) => {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.split('\n').includes(SNAPSHOT_HEADING)) blocks.push(index);
    });
    if (blocks.length === 0) return message;
    if (blocks.length > 1) {
      pages.delete(read.pageId);
      return message;
    }
    const block = result.content[blocks[0]];
    const text = apply({ pageId: read.pageId, variant: read.variant, full: read.full, text: block.text });
    if (text === block.text) return message;
    const content = result.content.map((item, index) => (index === blocks[0] ? { ...item, text } : item));
    return { ...message, result: { ...result, content } };
  };

  // The answer to tools/list with `full` in the schema of take_snapshot. The other tools are returned as they are.
  const describeTools = (result) => {
    if (result === null || typeof result !== 'object' || !Array.isArray(result.tools)) return result;
    const tools = result.tools.map((tool) => (tool?.name === 'take_snapshot' && tool.inputSchema !== null && typeof tool.inputSchema === 'object'
      ? { ...tool, inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, full: FULL_PROPERTY } } }
      : tool));
    return { ...result, tools };
  };

  return { apply, prepareCall, answer, describeTools };
}
