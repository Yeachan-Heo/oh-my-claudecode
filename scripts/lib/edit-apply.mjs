/**
 * Edit application for the edit_file tool: the hashline operations (PUT, CUT, REM, MV) and the find sections
 * (@@:open, @@:find, @@:rep, @@:repn, @@:before, @@:after). A pure library: no dependencies and no I/O, so the MCP
 * server and the hooks module read the same rules.
 *
 * The formats follow oh-my-pi (MIT): crates/edit/prompts/hashline.md and crates/edit/prompts/sloppy.md. Every operation
 * is counted against the original text, so two operations that share a line are refused with `overlap`.
 */

import { createHash } from 'node:crypto';

const ELLIPSIS = '\u2026';
const TAG = /^[0-9A-F]{4}$/;
const HEADER = /^\[(.*)\]$/;
const PUT_RANGE = /^PUT (\d+)\.=(\d+):$/;
const PUT_BEFORE = /^PUT <(\d+):$/;
const PUT_AFTER = /^PUT >(\d+|\$):$/;
const CUT_RANGE = /^CUT (\d+)\.=(\d+)$/;
const PUT_BLOCK = /^PUT (\d+)\*:$/;
const CUT_BLOCK = /^CUT (\d+)\*$/;
const MV = /^MV (.+)$/;
const BODY_ROW = /^\+(.*)$/s;
const ESCAPED_HEADER = /^\\+(?:@@:|\[)/;
const BARE_IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;
const FIND_ACTIONS = new Set(['@@:rep', '@@:repn', '@@:before', '@@:after']);

/**
 * The destination of an MV row: the text after `MV `, trimmed, with one pair of surrounding double quotes taken away. The
 * guards and the tool both read the destination through this function, so they judge the same path.
 */
export function moveDestination(rest) {
  const dest = rest.trim();
  return /^".*"$/.test(dest) ? dest.slice(1, -1) : dest;
}

/** A refused edit: `code` is one of the error kinds of the edit tool (edit.md:201). */
export class EditError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EditError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new EditError(code, message);
};

/** The snapshot tag of a text: the first four hex characters of its SHA-256, upper case, CRLF read as LF. */
export function snapshotTag(text) {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex').slice(0, 4).toUpperCase();
}

/**
 * The lines of a text (CRLF read as LF), whether the text ends with a newline, and its line ending: CRLF when the first line ends
 * with CRLF, LF otherwise. joinLines writes the lines back with that layout.
 */
export function splitLines(text) {
  const firstLf = text.indexOf('\n');
  const eol = firstLf > 0 && text[firstLf - 1] === '\r' ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized === '') return { lines: [], trailingNewline: false, eol };
  const lines = normalized.split('\n');
  const trailingNewline = lines[lines.length - 1] === '';
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline, eol };
}

/** The text of lines, joined with the line ending of the layout (as splitLines returns it), with a line ending at the end when the original had one. */
export function joinLines(lines, { trailingNewline, eol }) {
  if (lines.length === 0) return '';
  return lines.join(eol) + (trailingNewline ? eol : '');
}

/**
 * The sections of one tool input. A hashline section starts with [PATH#TAG]; a find section starts with @@:open PATH.
 * Inside a find section, a [ line with a # is a header too: it ends the find section. A literal row of that shape is written
 * with a backslash in front (see parseFind).
 */
export function parseInput(text) {
  const sections = [];
  let current = null;
  for (const line of splitLines(text).lines) {
    if (line.startsWith('@@:open')) {
      current = { format: 'find', body: [line] };
      sections.push(current);
      continue;
    }
    if (line.startsWith('[') && (current?.format !== 'find' || line.includes('#'))) {
      const match = HEADER.exec(line);
      if (!match) fail('parse', `not a header: ${line}`);
      const inner = match[1];
      const at = inner.lastIndexOf('#');
      if (at < 0) fail('missing_tag', `header ${line} has no #TAG`);
      const path = inner.slice(0, at);
      const tag = inner.slice(at + 1);
      if (!path) fail('parse', `header ${line} has no path`);
      if (!TAG.test(tag)) fail('parse', `tag ${tag} is not four upper-case hex characters`);
      current = { format: 'hashline', path, tag, body: [] };
      sections.push(current);
      continue;
    }
    if (!current) fail('parse', 'the input must start with [PATH#TAG] or @@:open PATH');
    current.body.push(line);
  }
  if (sections.length === 0) fail('parse', 'the input is empty');
  return sections;
}

/**
 * The operations of one hashline section. A range is 0-based and half-open (lines a..b-1); an insert is placed at a gap
 * (0 = before the first line, n = after the last; `end` stands for n). `rem` deletes the file, `mv` renames it after the edits.
 */
export function parseHashline(body) {
  const ops = [];
  let rem = false;
  let mv = null;
  let open = null; // the PUT or insert whose + rows are read now
  const finish = () => {
    if (open && open.op.body.length === 0) fail('parse', `${open.text} has no + rows; delete with CUT`);
    open = null;
  };
  for (const line of body) {
    const row = BODY_ROW.exec(line);
    if (row) {
      if (!open) fail('parse', `+ row without a PUT: ${line}`);
      open.op.body.push(row[1]);
      continue;
    }
    finish();
    let match;
    if ((match = PUT_RANGE.exec(line))) {
      const first = Number(match[1]);
      const last = Number(match[2]);
      if (first < 1 || last < first) fail('parse', `bad range in ${line}`);
      open = { text: line, op: { type: 'range', a: first - 1, b: last, body: [] } };
      ops.push(open.op);
    } else if ((match = PUT_BEFORE.exec(line))) {
      const at = Number(match[1]);
      if (at < 1) fail('parse', `bad line in ${line}`);
      open = { text: line, op: { type: 'insert', gap: at - 1, body: [] } };
      ops.push(open.op);
    } else if ((match = PUT_AFTER.exec(line))) {
      const gap = match[1] === '$' ? 'end' : Number(match[1]);
      if (gap !== 'end' && gap < 1) fail('parse', `bad line in ${line}`);
      open = { text: line, op: { type: 'insert', gap, body: [] } };
      ops.push(open.op);
    } else if ((match = PUT_BLOCK.exec(line))) {
      const at = Number(match[1]);
      if (at < 1) fail('parse', `bad line in ${line}`);
      open = { text: line, op: { type: 'block', line: at, cut: false, body: [] } };
      ops.push(open.op);
    } else if ((match = CUT_RANGE.exec(line))) {
      const first = Number(match[1]);
      const last = Number(match[2]);
      if (first < 1 || last < first) fail('parse', `bad range in ${line}`);
      ops.push({ type: 'range', a: first - 1, b: last, body: [] });
    } else if ((match = CUT_BLOCK.exec(line))) {
      const at = Number(match[1]);
      if (at < 1) fail('parse', `bad line in ${line}`);
      ops.push({ type: 'block', line: at, cut: true, body: [] });
    } else if (line === 'REM') {
      rem = true;
    } else if ((match = MV.exec(line))) {
      if (mv !== null) fail('parse', 'only one MV per section');
      mv = moveDestination(match[1]);
    } else {
      fail('parse', `unknown line: ${line}`);
    }
  }
  finish();
  if (rem && (ops.length > 0 || mv !== null)) fail('parse', 'REM stands alone in its section');
  return { ops, rem, mv };
}

/**
 * The edits of one find section: { path, edits: [{ action, find, body }] }. A row that starts with @@: or [ is written with one
 * more backslash in front of it, and one backslash is taken away here.
 */
export function parseFind(body) {
  const first = body[0] ?? '';
  if (!first.startsWith('@@:open ') || first.slice(8).trim() === '') {
    fail('parse', 'a find section starts with @@:open PATH');
  }
  const path = first.slice(8).trim();
  const edits = [];
  let pending = null;
  let mode = 'find';
  const unescape = (line) => (ESCAPED_HEADER.test(line) ? line.slice(1) : line);
  const flush = () => {
    if (!pending) return;
    if (pending.action === null) fail('parse', '@@:find without @@:rep, @@:repn, @@:before or @@:after');
    edits.push({ action: pending.action, find: pending.find, body: pending.body });
    pending = null;
  };
  for (const line of body.slice(1)) {
    if (line.startsWith('@@:')) {
      if (line === '@@:find') {
        flush();
        pending = { find: [], action: null, body: [] };
        mode = 'find';
        continue;
      }
      if (FIND_ACTIONS.has(line)) {
        if (!pending || pending.action !== null) fail('parse', `${line} without a @@:find`);
        if (pending.find.length === 0) fail('parse', '@@:find has no lines');
        pending.action = line.slice(3);
        mode = 'body';
        continue;
      }
      if (line === '@@:open' || line.startsWith('@@:open ')) fail('parse', 'one @@:open per find section');
      fail('parse', `unknown directive: ${line}`);
    }
    if (!pending) fail('parse', `text outside @@:find: ${line}`);
    if (mode === 'find') pending.find.push(unescape(line));
    else pending.body.push(unescape(line));
  }
  flush();
  if (edits.length === 0) fail('parse', 'no edit in the find section');
  return { path, edits };
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function rowsAt(lines, at, rows) {
  if (at + rows.length > lines.length) return false;
  for (let k = 0; k < rows.length; k++) if (lines[at + k] !== rows[k]) return false;
  return true;
}

// The matches of a find block: { start, end, capture }. A … row on the old side matches any run of lines between the
// rows around it; the shortest run is taken. A non-overlapping scan skips the lines of a match. The capture is kept as
// bounds and sliced once the edit is accepted, so an ambiguous edit does not retain a capture per head.
function matchFind(lines, find, nonOverlapping) {
  const at = find.indexOf(ELLIPSIS);
  const hasGap = at >= 0;
  const head = hasGap ? find.slice(0, at) : find;
  const tail = hasGap ? find.slice(at + 1) : [];
  // The tail positions are indexed once: a head that matches many lines must not rescan the suffix per head (n² on a
  // rejected ellipsis edit). The first tail at or after a head is the shortest run for that head.
  const tails = [];
  if (hasGap) {
    for (let j = 0; j + tail.length <= lines.length; j++) if (rowsAt(lines, j, tail)) tails.push(j);
  }
  const matches = [];
  let nextTail = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (!rowsAt(lines, i, head)) continue;
    let found = null;
    if (!hasGap) {
      found = { start: i, end: i + head.length, capture: null };
    } else {
      while (nextTail < tails.length && tails[nextTail] < i + head.length) nextTail++;
      if (nextTail < tails.length) {
        const j = tails[nextTail];
        found = { start: i, end: j + tail.length, capture: [i + head.length, j] };
      }
    }
    if (!found) continue;
    matches.push(found);
    if (nonOverlapping) i = found.end - 1;
  }
  return matches;
}

// The replacement rows with the … row replaced by the lines the old side captured.
function substitute(body, captured) {
  return body.flatMap((row) => (row === ELLIPSIS ? captured : [row]));
}

// @@:repn on a bare identifier: every whole-word occurrence on every line becomes the one replacement line.
function bareIdentifierRepn(lines, word, body) {
  if (body.length !== 1) fail('parse', '@@:repn on an identifier takes one replacement line');
  const pattern = new RegExp(`(?<![\\p{ID_Continue}$])${escapeRegExp(word)}(?![\\p{ID_Continue}$])`, 'gu');
  const ops = [];
  let matched = 0;
  lines.forEach((line, i) => {
    const next = line.replace(pattern, () => {
      matched++;
      return body[0];
    });
    if (next !== line) ops.push({ type: 'range', a: i, b: i + 1, body: [next] });
  });
  // A replacement equal to the word still matches: leave the no-op to applyOps, which refuses only a whole edit that
  // changes nothing. A mixed section keeps its other edits.
  if (matched === 0) fail('no_match', `no whole-word ${word} in the file`);
  return ops;
}

function compileEdit(lines, edit) {
  const { action, find, body } = edit;
  const gaps = find.filter((row) => row === ELLIPSIS).length;
  const bodyGaps = body.filter((row) => row === ELLIPSIS).length;
  if (gaps > 1) fail('parse', 'one … row at most on the old side');
  if (bodyGaps > 1) fail('parse', 'one … row at most on the new side');
  if (bodyGaps === 1 && gaps === 0) fail('parse', '… on the new side needs a … row on the old side');
  if (gaps === 1 && (find[0] === ELLIPSIS || find[find.length - 1] === ELLIPSIS)) {
    fail('parse', 'the … row on the old side needs old lines before and after it');
  }
  if (action === 'repn' && find.length === 1 && BARE_IDENTIFIER.test(find[0])) {
    return bareIdentifierRepn(lines, find[0], body);
  }
  const matches = matchFind(lines, find, action === 'repn');
  if (matches.length === 0) fail('no_match', `no match for ${find[0]}`);
  if (action !== 'repn' && matches.length > 1) {
    fail('ambiguous_boundary', `${matches.length} matches; @@:${action} needs one`);
  }
  return matches.map((match) => {
    const captured = match.capture ? lines.slice(match.capture[0], match.capture[1]) : null;
    const rows = bodyGaps === 0 ? body : substitute(body, captured);
    if (action === 'before') return { type: 'insert', gap: match.start, body: rows };
    if (action === 'after') return { type: 'insert', gap: match.end, body: rows };
    return { type: 'range', a: match.start, b: match.end, body: rows };
  });
}

/** The operations of a parsed find section, counted against `lines`. */
export function compileFind(lines, parsed) {
  return parsed.edits.flatMap((edit) => compileEdit(lines, edit));
}

/**
 * Apply range and insert operations to `lines` and return the new lines. Ranges may not overlap each other, and an insert
 * may not fall inside a range; an insert at its edges is fine. Throws EditError for a range or gap outside the file, for
 * overlapping operations, and for an edit that changes nothing.
 */
export function applyOps(lines, ops) {
  const n = lines.length;
  const ranges = [];
  const gaps = new Map();
  for (const op of ops) {
    if (op.type === 'range') {
      if (!Number.isInteger(op.a) || !Number.isInteger(op.b) || op.a < 0 || op.a >= op.b || op.b > n) {
        fail('out_of_range', `lines ${op.a + 1}..${op.b} are not in the file (${n} lines)`);
      }
      ranges.push(op);
    } else if (op.type === 'insert') {
      const gap = op.gap === 'end' ? n : op.gap;
      if (!Number.isInteger(gap) || gap < 0 || gap > n) fail('out_of_range', `insert at ${op.gap} is not in the file`);
      const rows = gaps.get(gap);
      if (rows) for (const row of op.body) rows.push(row);
      else gaps.set(gap, op.body.slice());
    } else {
      fail('parse', 'a block operation must be resolved to lines first');
    }
  }
  ranges.sort((x, y) => x.a - y.a);
  for (let k = 1; k < ranges.length; k++) {
    if (ranges[k - 1].b > ranges[k].a) fail('overlap', 'two operations change the same line');
  }
  for (const gap of gaps.keys()) {
    // Ranges are sorted and disjoint, so only the last range that starts before the gap can contain it.
    let lo = 0;
    let hi = ranges.length - 1;
    let before = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[mid].a < gap) {
        before = ranges[mid];
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (before && gap < before.b) fail('overlap', 'an insert falls inside a changed range');
  }
  const starts = new Map(ranges.map((range) => [range.a, range]));
  const out = [];
  // Append rows one by one: push(...rows) passes every row as a call argument and overflows the stack on a large edit.
  const append = (rows) => {
    for (const row of rows) out.push(row);
  };
  let i = 0;
  for (;;) {
    if (gaps.has(i)) append(gaps.get(i));
    if (i >= n) break;
    const range = starts.get(i);
    if (range) {
      append(range.body);
      i = range.b;
    } else {
      out.push(lines[i]);
      i++;
    }
  }
  if (out.length === n && out.every((line, k) => line === lines[k])) fail('no_change', 'the edit changes nothing');
  return out;
}
