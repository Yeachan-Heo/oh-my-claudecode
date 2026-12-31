/**
 * Snapshot memory of the native Chrome relay (browser-relay.mjs), switched on by OMC_BROWSER_SNAPSHOT_DELTA=1.
 *
 * A read of a page (take_snapshot, or an action with includeSnapshot) answers with "## Latest page snapshot" and the tree of the
 * page: one node per line, each line led by `uid=<id>` and indented two spaces per depth. chrome-devtools-mcp 1.17.0 gives every
 * snapshot new uids (`<snapshotId>_<n>`) and resolves only the uids of its latest snapshot (TextSnapshot.js, McpPage.js), so a
 * uid the agent holds stops naming its element after the next read. This module:
 *   - keeps, per page and view (verbose or not), the tree the agent was last given, and answers the next read with the changed
 *     lines only, or with "No change" when nothing changed;
 *   - keeps the agent's uids working. A node is the same node in two snapshots when its line and the lines of its ancestors are
 *     equal and unique in both. Its agent uid is then sent to the server as the uid of the node in the latest snapshot. A uid
 *     that no longer names one node is refused before anything is sent, and the agent is asked to read the page again.
 * The whole section is sent again when: the read is the first of its page and view, `full` is asked, the address differs or is
 * missing, the comparison would take more than COMPARE_LIMIT pairs of lines, or the changed lines are at least half the bytes of
 * the section. A section of an unknown shape is sent unchanged, and the memory of its page is dropped.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const SNAPSHOT_HEADING = '## Latest page snapshot';
// A node line: indentation, `uid=<id>`, then the attributes (empty or starting with a space).
const NODE_LINE = /^( *)uid=(\S+)(.*)$/;
const FIRST_NODE_LINE = /^ *uid=/;
// The comparison of two snapshots is cut to this many pairs of lines once their common start and end are removed.
const COMPARE_LIMIT = 4_000_000;
// More uids known for one page than this drop the memory of the page: its uids then go to the server unchanged.
const MAX_KNOWN_UIDS = 100_000;
// Arguments that carry an element uid (chrome-devtools-mcp 1.17.0 schemas): uid, from_uid, to_uid, elements[].uid of fill_form,
// and each string of args of evaluate_script.
const UID_FIELDS = ['uid', 'from_uid', 'to_uid'];

const digest = (text) => createHash('sha256').update(text).digest('hex');

function countKeys(nodes) {
  const counts = new Map();
  for (const node of nodes) counts.set(node.key, (counts.get(node.key) ?? 0) + 1);
  return counts;
}

// The text of a node line with `uid` in place of its own uid.
const nodeLine = (node, uid) => `${' '.repeat(node.depth * 2)}uid=${uid}${node.rest}`;

// The tree of the section that starts at line `heading`, or null when the section does not have the shape this module knows:
// a blank line is skipped, any other line must be a node, the first node is the root (RootWebArea) and each node is at most one
// depth below the node before it.
function readSection(lines, heading) {
  let end = heading + 1;
  while (end < lines.length && !lines[end].startsWith('## ')) end += 1;
  let first = heading + 1;
  while (first < end && !FIRST_NODE_LINE.test(lines[first])) first += 1;
  if (first === end) return null;
  const nodes = [];
  // The key of the node at each depth of the path to the current node.
  const path = [];
  for (let index = first; index < end; index += 1) {
    const line = lines[index];
    if (line.trim() === '') continue;
    const match = NODE_LINE.exec(line);
    if (match === null || match[1].length % 2 !== 0) return null;
    const depth = match[1].length / 2;
    if (depth > path.length || (depth === 0 && nodes.length > 0)) return null;
    const rest = match[3];
    // A node's key covers its own attributes and the key of its parent, so it names the node by its ancestors too. The address of
    // the root counts without its fragment.
    const keyed = depth === 0 ? rest.replace(/ url="([^"]*)"/, (_, address) => ` url="${address.split('#')[0]}"`) : rest;
    const key = digest(`${depth === 0 ? '' : path[depth - 1]}\n${keyed}`);
    path.length = depth;
    path.push(key);
    nodes.push({ index, depth, rest, uid: match[2], key });
  }
  const root = nodes[0];
  if (root.depth !== 0 || !root.rest.startsWith(' RootWebArea')) return null;
  const address = / url="([^"]*)"/.exec(root.rest);
  // The address without its fragment; an empty one counts as missing.
  const url = address === null ? null : address[1].split('#')[0] || null;
  return { first, end, nodes, url, last: nodes.at(-1).index };
}

// The nodes that the baseline and the new tree share, and the lines that went (-) or came (+), in order. A node is shared when its
// key is unique in both trees and its baseline uid still names it. Null when the comparison is larger than COMPARE_LIMIT.
function compare(baseline, now, known) {
  const baseCount = countKeys(baseline);
  const nowCount = countKeys(now);
  const nowByKey = new Map();
  for (const node of now) if (nowCount.get(node.key) === 1) nowByKey.set(node.key, node);
  const shared = new Map();
  for (const node of baseline) {
    if (baseCount.get(node.key) !== 1) continue;
    const target = nowByKey.get(node.key);
    if (target !== undefined && known.get(node.uid) === target.uid) shared.set(node.key, target);
  }
  // Lines that are not shared get a sentinel that equals nothing, so the common subsequence can only pair shared nodes.
  const left = baseline.map((node, i) => (shared.has(node.key) ? node.key : `\u0000-${i}`));
  const right = now.map((node, j) => (shared.get(node.key) === node ? node.key : `\u0000+${j}`));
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
  const changes = [];
  let a = 0;
  let b = 0;
  for (const [pa, pb] of pairs) {
    while (a < pa) changes.push({ sign: '-', node: baseline[a++] });
    while (b < pb) changes.push({ sign: '+', node: now[b++] });
    a = pa + 1;
    b = pb + 1;
  }
  while (a < baseline.length) changes.push({ sign: '-', node: baseline[a++] });
  while (b < now.length) changes.push({ sign: '+', node: now[b++] });
  // The index in `now` of each shared node, with the uid the agent already has for it.
  const kept = new Map(pairs.map(([pa, pb]) => [pb, baseline[pa].uid]));
  return { changes, kept };
}

// True when the changed lines are at least half the bytes of the whole section.
function tooLargeForDelta(changes, nodes) {
  const deltaBytes = changes.reduce((sum, { sign, node }) => sum + Buffer.byteLength(`${sign} ${nodeLine(node, node.uid)}`) + 1, 0);
  const fullBytes = nodes.reduce((sum, node) => sum + Buffer.byteLength(nodeLine(node, node.uid)) + 1, 0);
  return deltaBytes * 2 >= fullBytes;
}

// The uid the agent gets for a node of a section (a uid of the server's latest snapshot).
const viewNode = (node, uid) => ({ key: node.key, depth: node.depth, rest: node.rest, uid });

export function createSnapshotMemory() {
  // pageId -> { nodes: nodes of the server's latest snapshot, known: agent uid -> server uid, dead: agent uids that name nothing now,
  //             views: variant -> { rootKey, url, readNo, nodes: what the agent was given last (uids as the agent has them) } }
  const pages = new Map();
  let readCount = 0;

  const pageOf = (pageId) => {
    let page = pages.get(pageId);
    if (page === undefined) {
      page = { nodes: [], known: new Map(), dead: new Set(), views: new Map() };
      pages.set(pageId, page);
    }
    return page;
  };

  // Moves the agent's uids to the new snapshot of the page. A uid is kept when its node is the same node in both snapshots.
  const carry = (page, now) => {
    const before = countKeys(page.nodes);
    const after = countKeys(now);
    const nowByKey = new Map();
    for (const node of now) if (after.get(node.key) === 1) nowByKey.set(node.key, node);
    const beforeByUid = new Map(page.nodes.map((node) => [node.uid, node]));
    const known = new Map();
    const dead = new Set();
    for (const [agentUid, serverUid] of page.known) {
      const old = beforeByUid.get(serverUid);
      if (old !== undefined && before.get(old.key) === 1 && after.get(old.key) === 1) known.set(agentUid, nowByKey.get(old.key).uid);
      else dead.add(agentUid);
    }
    page.nodes = now;
    page.known = known;
    page.dead = dead;
  };

  // The text of the section, shaped for the agent: the lines before the tree stay in every answer.
  const applySection = ({ pageId, variant, full }, lines, heading, section) => {
    const page = pages.get(pageId);
    const rootKey = section.nodes[0].key;
    const view = page.views.get(variant);
    const head = lines.slice(heading, section.first);
    const tail = lines.slice(section.last + 1, section.end);
    const after = lines.slice(section.end);
    let diff = null;
    if (!full && view !== undefined && view.rootKey === rootKey && section.url !== null && view.url === section.url) {
      diff = compare(view.nodes, section.nodes, page.known);
    }
    if (diff !== null && diff.changes.length === 0) {
      return [...lines.slice(0, heading), ...head, `No change on page ${pageId} since snapshot #${view.readNo}.`, ...tail, ...after].join('\n');
    }
    if (diff !== null && !tooLargeForDelta(diff.changes, section.nodes)) {
      readCount += 1;
      const number = readCount;
      const header = `Snapshot #${number} of page ${pageId}, changed since snapshot #${view.readNo} (- removed, + added):`;
      const changeLines = diff.changes.map(({ sign, node }) => `${sign} ${nodeLine(node, node.uid)}`);
      const nodes = section.nodes.map((node, j) => {
        const uid = diff.kept.get(j);
        if (uid !== undefined) return viewNode(node, uid);
        page.known.set(node.uid, node.uid);
        return viewNode(node, node.uid);
      });
      page.views.set(variant, { rootKey, url: section.url, readNo: number, nodes });
      return [...lines.slice(0, heading), ...head, header, ...changeLines, ...tail, ...after].join('\n');
    }
    // The whole section, as the server wrote it.
    readCount += 1;
    const number = readCount;
    const body = lines.slice(heading, section.end);
    body.splice(section.last - heading + 1, 0, `Snapshot #${number} of page ${pageId}.`);
    for (const node of section.nodes) page.known.set(node.uid, node.uid);
    page.views.set(variant, { rootKey, url: section.url, readNo: number, nodes: section.nodes.map((node) => viewNode(node, node.uid)) });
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
    carry(pageOf(pageId), section.nodes);
    const shaped = applySection({ pageId, variant, full }, lines, headings[0], section);
    if (pages.get(pageId).known.size > MAX_KNOWN_UIDS) pages.delete(pageId);
    return shaped;
  };

  // The arguments of a call to the server: the uids the agent gave are replaced by the server's uids, and `full` is taken out (the
  // server's schemas do not take it). `refusal` is the text of an answer that the call gets without reaching the server.
  // `read` says which page and view the call reads, or is null.
  const prepareCall = (message) => {
    const params = message.params ?? {};
    const args = params.arguments;
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return { message, refusal: null, read: null };
    const next = { ...args };
    const full = next.full === true;
    const hasFull = Object.hasOwn(next, 'full');
    delete next.full;
    const pageId = Number.isInteger(args.pageId) ? args.pageId : null;
    const page = pageId === null ? undefined : pages.get(pageId);
    let changed = hasFull;
    let refusal = null;
    if (page !== undefined) {
      const resolve = (value) => {
        if (typeof value !== 'string') return value;
        if (page.known.has(value)) {
          if (page.known.get(value) !== value) changed = true;
          return page.known.get(value);
        }
        if (page.dead.has(value)) {
          refusal ??= `uid ${value} does not name an element of page ${pageId} any more: take a new snapshot with take_snapshot and use the uids it gives.`;
        }
        return value;
      };
      for (const field of UID_FIELDS) {
        if (typeof next[field] === 'string') next[field] = resolve(next[field]);
      }
      if (Array.isArray(next.elements)) {
        next.elements = next.elements.map((element) => (element !== null && typeof element === 'object' && typeof element.uid === 'string'
          ? { ...element, uid: resolve(element.uid) }
          : element));
      }
      if (params.name === 'evaluate_script' && Array.isArray(next.args)) next.args = next.args.map(resolve);
    }
    if (refusal !== null) return { message, refusal, read: null };
    const read = pageId === null ? null : { pageId, variant: args.verbose === true ? 'verbose' : 'default', full };
    if (!changed) return { message, refusal: null, read };
    return { message: { ...message, params: { ...params, arguments: next } }, refusal: null, read };
  };

  // The answer of a call that read a page: its snapshot section is shaped. Any other answer is returned as it is.
  const answer = (read, message) => {
    const result = message.result;
    if (read === null || result === null || typeof result !== 'object' || result.isError === true || !Array.isArray(result.content)) return message;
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

  return { apply, prepareCall, answer };
}
