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

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const isTreeText = (text) => text.split('\n').some(line => TREE_ROW.test(line));
// The label and the value are quoted, so a word inside them is not the field.
const isFocusedRow = (line) => FOCUSED.test(line.replace(QUOTED, ''));

const marker = (omitted) => `[tree trimmed: ${omitted} lines omitted]`;
// Added to a focused row that is cut on its own, when the focused rows alone exceed the budget.
const ROW_MARK = ' [focused row trimmed]';

// The longest prefix of the text that fits the budget in bytes, cut at a character boundary.
function cutToBytes(text, budget) {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (bytes(text.slice(0, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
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
  const head = headOf(keep);
  const slot = keep > 0 ? slotOf(keep) : 0;
  const rows = focused.slice(0, keep).map((index) => fitRow(lines[index], slot));
  return (head ? [head, ...rows] : rows).join('\n');
}

// The row, or its first part with ROW_MARK, in at most `slot` bytes counting its newline.
function fitRow(line, slot) {
  if (bytes(line) + 1 <= slot) return line;
  return cutToBytes(line, slot - 1 - bytes(ROW_MARK)) + ROW_MARK;
}

// The driver's error codes for a missing window and for a permission that is not granted.
const FAILURE_NOTES = [
  [/window_not_found/, 'Computer use: the window was not found. List the windows again before acting.'],
  [/permission_denied/, 'Computer use: permission was denied. Grant the accessibility or screen recording permission, or the permission mode the driver needs, then retry.'],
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
