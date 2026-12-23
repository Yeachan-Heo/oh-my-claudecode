import { Buffer } from 'node:buffer';
/**
 * Shape of the computer-use observations (opt-in OMC_COMPUTER=1). A snapshot of the qwen-cua-driver MCP server is a text block:
 * a header line, then the accessibility tree with one `[N]` element line per row. A row that carries the `focused` field is
 * kept. The tree is cut to TREE_BUDGET_BYTES; the image blocks (screenshots) are not touched. The replacement goes through
 * composeToolOutput (post-tool-verifier.mjs), the one PostToolUse composer.
 */

import { isComputerTool } from './lib/computer-use.mjs';

export const TREE_BUDGET_BYTES = 12000;

const TREE_ROW = /^[\s+\-~]*\[\d+\]/;
const QUOTED = /"(?:[^"\\]|\\.)*"/g;
const FOCUSED = /\bfocused\b/;
// The same pattern with a capture group: split() puts the quoted strings at the odd indexes.
const QUOTED_SPLIT = /("(?:[^"\\]|\\.)*")/;

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const isTreeText = (text) => text.split('\n').some(line => TREE_ROW.test(line));
// The label and the value are quoted, so a word inside them is not the field.
const isFocusedRow = (line) => FOCUSED.test(line.replace(QUOTED, ''));

const marker = (omitted) => `[tree trimmed: ${omitted} lines omitted]`;
// Added to a focused row that is cut on its own, when the focused rows alone exceed the budget.
const ROW_MARK = ' [focused row trimmed]';

// A row cut by shortening its quoted values, the longest first, so the bare word `focused` outside the quotes stays. The text
// outside the quotes is kept. Each shortened value ends with an ellipsis, the visible mark of the cut. The result may still be longer than `allowed`; the caller then cuts the row.
function shrinkRow(line, allowed) {
  const parts = line.split(QUOTED_SPLIT);
  const quoted = parts.flatMap((part, index) => (index % 2 === 1 ? [index] : [])).sort((a, b) => parts[b].length - parts[a].length);
  for (const index of quoted) {
    const excess = bytes(parts.join('')) - allowed;
    if (excess <= 0) break;
    const inner = parts[index].slice(1, -1);
    const room = bytes(inner) - excess;
    parts[index] = `"${cutToBytes(inner, room - bytes('…'))}…"`;
  }
  return parts.join('');
}

// The longest prefix of the text that fits the budget in bytes, cut at a character boundary.
function cutToBytes(text, budget) {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (bytes(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  // A cut between the two halves of a surrogate pair leaves a lone surrogate, which encodes as U+FFFD: step back over the pair.
  const before = text.charCodeAt(low - 1);
  const after = text.charCodeAt(low);
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) low -= 1;
  return text.slice(0, low);
}

/**
 * Cuts a text to the budget in bytes. The lines from the start are kept while they fit, then the focused rows that are not yet
 * kept, with one line that says how many lines were cut. The focused rows stay whole. When they alone exceed the budget, each one
 * is cut on its own (see trimFocusedRows). Returns the text unchanged when it fits.
 */
export function trimTree(text, budget = TREE_BUDGET_BYTES) {
  if (bytes(text) <= budget) return text;
  const lines = text.split('\n');
  const focused = lines.flatMap((line, index) => (isFocusedRow(line) ? [index] : []));
  const isFocused = new Set(focused);
  // The bytes of the focused rows not yet taken from the start, so that the rows which must stay always fit, and the room for the
  // marker (its longest form). A focused row taken from the start moves from `reserve` to `used`, so it is counted once.
  const markerBytes = bytes(marker(lines.length));
  let reserve = focused.reduce((sum, index) => sum + bytes(lines[index]) + 1, 0);
  if (reserve + markerBytes > budget) return trimFocusedRows(lines, focused, budget);

  let end = 0;
  let used = 0;
  while (end < lines.length) {
    const size = bytes(lines[end]) + 1;
    if (isFocused.has(end)) {
      used += size;
      reserve -= size;
    } else {
      if (used + size + reserve + markerBytes > budget) break;
      used += size;
    }
    end += 1;
  }

  const tail = focused.filter(index => index >= end);
  const omitted = lines.length - end - tail.length;
  const out = lines.slice(0, end);
  if (omitted > 0) out.push(marker(omitted));
  for (const index of tail) out.push(lines[index]);
  return out.join('\n');
}

// The focused rows, with the marker, do not fit the budget. Only the focused rows are kept. Each one is kept whole when it fits its
// share of the budget, and is otherwise cut on its own and marked with ROW_MARK. Rows that cannot hold their mark are left out,
// and the marker counts every line that is not kept.
function trimFocusedRows(lines, focused, budget) {
  const headOf = (keep) => (keep < lines.length ? marker(lines.length - keep) : '');
  const slotOf = (keep) => Math.floor((budget - (headOf(keep) ? bytes(headOf(keep)) + 1 : 0)) / keep);
  let keep = focused.length;
  while (keep > 0 && slotOf(keep) < bytes(ROW_MARK) + 2) keep -= 1;
  if (keep === 0) {
    // No focused row fits next to the marker: the marker alone is kept, and nothing when the marker does not fit either.
    const alone = marker(lines.length);
    return bytes(alone) <= budget ? alone : '';
  }
  const head = headOf(keep);
  const slot = slotOf(keep);
  const rows = focused.slice(0, keep).map((index) => fitRow(lines[index], slot));
  return (head ? [head, ...rows] : rows).join('\n');
}

// The row, with its quoted values shortened, or else its first part with ROW_MARK, in at most `slot` bytes counting its newline.
function fitRow(line, slot) {
  if (bytes(line) + 1 <= slot) return line;
  const shrunk = shrinkRow(line, slot - 1);
  if (bytes(shrunk) + 1 <= slot) return shrunk;
  return cutToBytes(line, slot - 1 - bytes(ROW_MARK)) + ROW_MARK;
}

// The driver's failure texts for a missing window and for a permission that is not granted: the structured codes of the
// qwen-cua-driver fork (window_target_not_found, window_id_not_found, px_window_not_found), and permission_denied with its
// accessibility, screen recording and tcc forms. Upstream trycua/cua also says "... is stale or no longer running".
const FAILURE_NOTES = [
  [/\b(?:px_)?window(?:_id|_target)?_not_found\b|no longer running/i, 'Computer use: the window was not found. List the windows again before acting.'],
  [/permission[ _]denied/i, 'Computer use: permission was denied. Grant the accessibility or screen recording permission, or the permission mode the driver needs, then retry.'],
];

/**
 * The state note added to the guidance after a failed computer-use call: the window is missing, or a permission is not granted.
 * Empty for other errors and for other tools.
 */
export function computerFailureNote(toolName, error) {
  if (!isComputerTool(toolName)) return '';
  const text = String(error ?? '');
  return FAILURE_NOTES.filter(([pattern]) => pattern.test(text)).map(([, note]) => note).join(' ');
}

/**
 * Trims the tree of a computer-use tool result. The result is an object with a `content` array of blocks, or the array itself. Only
 * text blocks that hold an element tree are changed. Returns `{ changed, value }`, where `value` has the shape of the input with the
 * trimmed blocks.
 */
export function observeComputerResult(toolName, toolResponse, budget = TREE_BUDGET_BYTES) {
  const unchanged = { changed: false, value: toolResponse };
  if (!isComputerTool(toolName)) return unchanged;
  const blocks = Array.isArray(toolResponse) ? toolResponse : toolResponse?.content;
  if (!Array.isArray(blocks)) return unchanged;

  let changed = false;
  const content = blocks.map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || !isTreeText(block.text)) return block;
    const text = trimTree(block.text, budget);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  if (!changed) return unchanged;
  return { changed, value: Array.isArray(toolResponse) ? content : { ...toolResponse, content } };
}
