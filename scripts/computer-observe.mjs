/**
 * Shape of the computer-use observations (opt-in OMC_COMPUTER=1). A snapshot of the qwen-cua-driver MCP server is a text block:
 * a header line, then the accessibility tree with one `[N]` element line per row, for example `  - [3] Button "Save" focused`.
 * The driver writes the bare word `focused` into the row body of the focused element: format_app_body in
 * packages/cua-driver/rust/crates/platform-macos/src/ax/projection.rs (qwen-code). Labels and values are written as JSON strings,
 * so a word inside them is quoted and is not the field. A focused row is kept when the tree is cut, and its quoted values are
 * shortened to make room; when its unquoted text alone does not fit, the cut may still take its last word (best effort). The
 * tree is cut to TREE_BUDGET_BYTES; the image blocks (screenshots) are not touched. The replacement goes through
 * composeToolOutput (post-tool-verifier.mjs), the one PostToolUse composer.
 */

import { isComputerTool } from './lib/computer-use.mjs';

export const TREE_BUDGET_BYTES = 12000;

const TREE_ROW = /^[\s+\-~]*\[\d+\]/;
const QUOTED = /"(?:[^"\\]|\\.)*"/g;
// The same pattern with a capture group: split() puts the quoted strings at the odd indexes.
const QUOTED_SPLIT = /("(?:[^"\\]|\\.)*")/;
const FOCUSED = /\bfocused\b/;

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const isTreeText = (text) => text.split('\n').some(line => TREE_ROW.test(line));
// The label and the value are quoted, so a word inside them is not the field.
const isFocusedRow = (line) => FOCUSED.test(line.replace(QUOTED, ''));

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

// The bytes each row may keep when `room` bytes are shared out. A row shorter than the even share keeps its size, and the longer
// rows share what is left, so the room is used and the long row is not cut more than the total needs.
function rowAllowances(rows, room) {
  const sizes = rows.map(row => bytes(row));
  const order = sizes.map((_, index) => index).sort((a, b) => sizes[a] - sizes[b]);
  const allowances = new Array(rows.length).fill(0);
  let left = room;
  order.forEach((index, position) => {
    allowances[index] = Math.max(0, Math.min(sizes[index], Math.floor(left / (rows.length - position))));
    left -= allowances[index];
  });
  return allowances;
}

// A row cut to `allowed` bytes by shortening its quoted strings, the longest first. The text outside the quotes, where the bare
// word `focused` stands, is kept.
function shrinkRow(line, allowed) {
  const parts = line.split(QUOTED_SPLIT);
  const quoted = parts.flatMap((part, index) => (index % 2 === 1 ? [index] : [])).sort((a, b) => parts[b].length - parts[a].length);
  for (const index of quoted) {
    const excess = bytes(parts.join('')) - allowed;
    if (excess <= 0) break;
    const inner = parts[index].slice(1, -1);
    const room = bytes(inner) - excess;
    parts[index] = `"${room > bytes('…') ? `${cutToBytes(inner, room - bytes('…'))}…` : ''}"`;
  }
  return parts.join('');
}

/**
 * Cuts a text to the budget in bytes. The lines from the start are kept while they fit, then the focused rows that are not yet
 * kept, with one line that says how many lines were cut. Returns the text unchanged when it fits, and an empty text when the
 * marker that says lines were cut does not fit: a cut marker would misreport the omission.
 */
export function trimTree(text, budget = TREE_BUDGET_BYTES) {
  if (bytes(text) <= budget) return text;
  const lines = text.split('\n');
  const focused = lines.flatMap((line, index) => (isFocusedRow(line) ? [index] : []));
  const marker = (omitted) => `[tree trimmed: ${omitted} lines omitted; call get_window_state again with query or max_elements to read them]`;
  // Room for the marker (its longest form) and for every focused row, so the rows that must stay always fit.
  const reserve = bytes(marker(lines.length))
    + focused.reduce((sum, index) => sum + bytes(lines[index]) + 1, 0);

  let end = 0;
  let used = 0;
  while (end < lines.length) {
    const size = bytes(lines[end]) + 1;
    if (used + size + reserve > budget) break;
    used += size;
    end += 1;
  }

  const tail = focused.filter(index => index >= end);
  const omitted = lines.length - end - tail.length;
  const out = lines.slice(0, end);
  if (omitted > 0) {
    if (bytes(marker(omitted)) > budget) return '';
    out.push(marker(omitted));
  }
  const rows = tail.map(index => lines[index]);
  // When the marker and the focused rows alone are over the budget, the quoted values of those rows are shortened, each row to its
  // share of the room, so the cut at the end of the text rarely takes the word `focused` at the end of a row.
  const prefix = out.reduce((sum, line) => sum + bytes(line), 0) + out.length;
  const rowBytes = rows.reduce((sum, row) => sum + bytes(row), 0) + rows.length - 1;
  const allowances = rowAllowances(rows, budget - prefix - (rows.length - 1));
  out.push(...(prefix + rowBytes > budget ? rows.map((row, index) => shrinkRow(row, allowances[index])) : rows));
  const result = out.join('\n');
  return bytes(result) > budget ? cutToBytes(result, budget) : result;
}

// The driver's error codes for a missing window and for a permission that is not granted.
// The failure texts of the qwen-cua-driver fork (packages/cua-driver: window_target.rs, server.rs, recovery_hint.rs): the
// structured codes window_target_not_found, window_id_not_found and px_window_not_found, and permission_denied with its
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
 * Trims the tree of a computer-use tool result. Only text blocks that hold an element tree are changed. Returns
 * `{ changed, value }`, where `value` is the result with the trimmed blocks.
 */
export function observeComputerResult(toolName, toolResponse, budget = TREE_BUDGET_BYTES) {
  const unchanged = { changed: false, value: toolResponse };
  if (!isComputerTool(toolName)) return unchanged;
  if (!toolResponse || typeof toolResponse !== 'object' || !Array.isArray(toolResponse.content)) return unchanged;

  let changed = false;
  const content = toolResponse.content.map((block) => {
    if (block?.type !== 'text' || typeof block.text !== 'string' || !isTreeText(block.text)) return block;
    const text = trimTree(block.text, budget);
    if (text === block.text) return block;
    changed = true;
    return { ...block, text };
  });
  return changed ? { changed, value: { ...toolResponse, content } } : unchanged;
}
