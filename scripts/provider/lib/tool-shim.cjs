'use strict';
// Tool shim for a model without native tool calling (models.<tier>.toolShim, switch OMC_PROVIDER_TOOL_SHIM=1).
// The text protocol only: the prompt that describes the tools, the form of a call, and the reader of the calls in
// an answer. The translation of the request and of the answer is in wire.cjs. Pure functions, no I/O.

const OPEN = '<tool_call>';
const CLOSE = '</tool_call>';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The system text that tells the model which tools exist and how to call them. choice is the request's tool_choice.
function toolShimPrompt(tools, choice) {
  const lines = [
    'You can call the tools listed below. To call one, write a line of this form and nothing else on it:',
    '<tool_call>{"name": "<tool name>", "arguments": {<arguments as a JSON object>}}</tool_call>',
    'The client runs the call and sends its result back in a <tool_result> block. Do not describe a call instead of making it.',
    'A call inside a fenced code block or inside backticks is only an example: the client does not run it.',
  ];
  if (isObject(choice) && choice.type === 'any') lines.push('You must call one of the tools below in this answer.');
  if (isObject(choice) && choice.type === 'tool' && typeof choice.name === 'string') {
    lines.push(`You must call the tool ${choice.name} in this answer.`);
  }
  lines.push('Tools:');
  for (const tool of tools) {
    const description = typeof tool.description === 'string' && tool.description !== '' ? `: ${tool.description}` : '';
    const schema = isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} };
    lines.push(`- ${tool.name}${description}`, `  arguments schema: ${JSON.stringify(schema)}`);
  }
  return lines.join('\n');
}

// A call as the model wrote it in an earlier turn.
function callText(name, input) {
  return `<tool_call>${JSON.stringify({ name, arguments: input })}</tool_call>`;
}

// The call in a JSON body, or null when the body is not an object with a name and an object of arguments.
function callOf(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isObject(value) || typeof value.name !== 'string' || value.name === '') return null;
  let input = value.arguments === undefined ? {} : value.arguments;
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  return isObject(input) ? { name: value.name, input } : null;
}

// The call that opens at index open. It ends at the first closing tag after which the JSON is a valid call, so a closing
// tag inside an argument does not end it. Returns { call, end } or null.
function readCall(text, open) {
  const start = open + OPEN.length;
  for (let close = text.indexOf(CLOSE, start); close !== -1; close = text.indexOf(CLOSE, close + CLOSE.length)) {
    const call = callOf(text.slice(start, close));
    if (call) return { call, end: close + CLOSE.length };
  }
  return null;
}

// The code of an answer: its fences and its code spans. The containers are the blockquote, { quote: true }, and the list
// item, { col }, where col is the index in the line where the item's content begins. They stay open from line to line,
// as in CommonMark: a line continues a blockquote with its marker, and a list item with an indentation of col or more
// (measured from the end of the outer containers' markers), and a blank line continues a list item. A line that
// continues a container closes the containers it leaves, except that a non-blank line that starts no block continues
// the open paragraph (a lazy line). A fence is a run of at least three backticks or tildes indented at most 3 columns
// from its container's content; a backtick fence's info string has no backtick. It closes with a run of the same
// character, at least as long, indented at most 3 columns. A fence ends with its container: the first line that leaves
// a blockquote ends a fence inside it; a fence in a list item is also read to its closing run (see readCode). A list
// marker may have any indentation inside a container and
// at most 3 columns at the top level; an indented line of 4 columns or more that is not a list item is not a fence. A
// span is a backtick run closed by the next run of the same length in its paragraph; a run with no such closer is text.
// Lines are read after expandTabs, so the patterns see spaces only. A line that starts an ATX heading or a thematic break
// is not a lazy continuation. At most MAX_DEPTH containers are open; a marker deeper than that is text. A fence inside a
// list item is read in two ways (see readCode): it ends with the item, or it ends only at its closing run. A call inside
// code in either way is quoted.
const MAX_DEPTH = 32;
const BLOCKQUOTE = /^ *>/;
const LIST_ITEM = /^( *)([-+*]|\d{1,9}[.)])( *)/;
const FENCE_OPEN = /^ *(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE = /^ *(`{3,}|~{3,}) *$/;
const ATX_HEADING = /^ {0,3}#{1,6}(?: |$)/;
const THEMATIC_BREAK = /^ {0,3}([-*_])(?: *\1){2,} *$/;

// The number of leading spaces of s.
const indent = (s) => /^ */.exec(s)[0].length;

// The line with each tab replaced by the spaces up to the next multiple of 4 columns, so that a column is an index into
// the line. Columns count characters, the unit of the indexes.
function expandTabs(line) {
  if (!line.includes('\t')) return line;
  let out = '';
  let from = 0;
  for (let tab = line.indexOf('\t'); tab !== -1; tab = line.indexOf('\t', from)) {
    out += line.slice(from, tab);
    out += ' '.repeat(4 - (out.length % 4));
    from = tab + 1;
  }
  return out + line.slice(from);
}

// The length of the blockquote marker that starts rest (at most 3 columns of indentation, and one optional space after
// the '>'), or -1.
function quoteLen(rest) {
  const marker = BLOCKQUOTE.exec(rest);
  if (!marker || indent(rest) > 3) return -1;
  return marker[0].length + (rest[marker[0].length] === ' ' ? 1 : 0);
}

// The list marker that starts rest, or null. A marker must be followed by a space or the end of the line. Inside a
// container it may have any indentation; at the top level, at most 3 columns.
function listItem(rest, nested) {
  const item = LIST_ITEM.exec(rest);
  if (!item || (item[3] === '' && item[0].length < rest.length)) return null;
  if (!nested && indent(rest) > 3) return null;
  return item;
}

// True when rest starts a block that cannot be a lazy continuation of a paragraph.
function startsBlock(rest) {
  return quoteLen(rest) !== -1 || listItem(rest, true) !== null || fenceOpen(rest) !== null
    || ATX_HEADING.test(rest) || THEMATIC_BREAK.test(rest);
}

// The fence that rest opens, or null.
function fenceOpen(rest) {
  const fence = FENCE_OPEN.exec(rest);
  if (!fence || indent(rest) > 3 || (fence[1][0] === '`' && fence[2].includes('`'))) return null;
  return { ch: fence[1][0], len: fence[1].length };
}

// True when rest closes the fence.
function fenceCloses(rest, fence) {
  const close = FENCE_CLOSE.exec(rest);
  return close !== null && indent(rest) <= 3 && close[1][0] === fence.ch && close[1].length >= fence.len;
}

// How many containers of the stack the line continues, and the index where the rest of the line begins.
function continued(line, stack) {
  let pos = 0;
  let matched = 0;
  for (; matched < stack.length; matched++) {
    const container = stack[matched];
    const rest = line.slice(pos);
    if (container.quote) {
      const len = quoteLen(rest);
      if (len === -1) break;
      pos += len;
    } else if (rest.trim() !== '') {
      if (indent(rest) < container.col - pos) break;
      pos = container.col;
    }
  }
  return { matched, pos };
}

// Pushes the containers that open at pos on the line and returns the index where the rest of the line begins.
function openNew(line, pos, stack) {
  for (;;) {
    if (stack.length >= MAX_DEPTH) return pos;
    const rest = line.slice(pos);
    const quote = quoteLen(rest);
    if (quote !== -1) {
      stack.push({ quote: true });
      pos += quote;
      continue;
    }
    const item = listItem(rest, stack.length > 0);
    if (!item) return pos;
    // The content starts after the marker and one to four spaces; five or more spaces leave one for the content.
    const gap = item[3].length;
    const col = pos + item[0].length - gap + (gap >= 1 && gap <= 4 ? gap : 1);
    stack.push({ col });
    pos = col;
  }
}

// The code spans of the paragraph [from, to): each backtick run that has a closer of its length opens a span. A pass
// from the end finds, for each run, the next run of its length, so the pairing takes time linear in the number of runs.
function spanRanges(text, from, to, out) {
  const runs = [...text.slice(from, to).matchAll(/`+/g)].map((m) => [from + m.index, m[0].length]);
  const closer = new Array(runs.length);
  const next = new Map();
  for (let i = runs.length - 1; i >= 0; i--) {
    closer[i] = next.get(runs[i][1]) ?? -1;
    next.set(runs[i][1], i);
  }
  for (let i = 0; i < runs.length; i++) {
    const close = closer[i];
    if (close === -1) continue;
    out.push([runs[i][0], runs[close][0] + runs[close][1]]);
    i = close;
  }
}

// The code of a text as [start, end) ranges, in both readings (see readCode), in no particular order.
function codeRanges(text) {
  return [...readCode(text, false), ...readCode(text, true)];
}

// The code of a text in one reading, as [start, end) ranges in order: the fenced blocks, from the opening line through the
// closing line (or to the line that leaves the fence's container, or to the end of the text), and the code spans of each
// paragraph. Strict: a fence ends with its container. Lenient: a fence that opens in a list item ignores the containers
// until a line whose text from the item's content column closes it; with no such line it runs to the end of the text.
function readCode(text, lenient) {
  const ranges = [];
  const stack = [];
  let fence = null;
  let para = -1;
  const endPara = (end) => {
    if (para !== -1) spanRanges(text, para, end, ranges);
    para = -1;
  };
  let start = 0;
  for (const raw of text.split('\n')) {
    const lineStart = start;
    start += raw.length + 1;
    const line = expandTabs(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
    if (fence?.col !== undefined) {
      if (fenceCloses(line.slice(fence.col), fence)) {
        ranges.push([fence.start, start]);
        fence = null;
      }
      continue;
    }
    const { matched, pos: kept } = continued(line, stack);
    if (fence) {
      if (matched === stack.length) {
        if (fenceCloses(line.slice(kept), fence)) {
          ranges.push([fence.start, start]);
          fence = null;
        }
        continue;
      }
      ranges.push([fence.start, lineStart]);
      fence = null;
    }
    const unmatched = matched < stack.length;
    const lazy = unmatched && line.slice(kept).trim() !== '' && para !== -1 && !startsBlock(line.slice(kept));
    let pos = kept;
    if (!lazy) {
      if (unmatched) {
        stack.length = matched;
        endPara(lineStart);
      }
      const before = stack.length;
      pos = openNew(line, pos, stack);
      if (stack.slice(before).some((container) => !container.quote)) endPara(lineStart);
    }
    const rest = line.slice(pos);
    if (rest.trim() === '') {
      endPara(lineStart);
      continue;
    }
    const opened = fenceOpen(rest);
    if (opened) {
      endPara(lineStart);
      const item = lenient ? stack.findLast((container) => !container.quote) : undefined;
      fence = { ...opened, start: lineStart, col: item?.col };
      continue;
    }
    if (para === -1) para = lineStart;
  }
  endPara(text.length);
  if (fence) ranges.push([fence.start, text.length]);
  return ranges;
}

// True when the position is inside one of the code ranges.
const inCode = (ranges, at) => ranges.some(([from, to]) => at >= from && at < to);

// The calls and the text of an answer. A call inside code is quoted text, not a call. Any call that is not valid makes the
// whole answer plain text: calls: [] and text unchanged. The text is trimmed only when there are calls.
function parseToolShim(text) {
  const calls = [];
  const spans = [];
  // An accepted call is blanked in masked, line breaks kept, so its backticks and fences do not count as code for the
  // tags after it.
  let masked = text;
  let ranges = codeRanges(masked);
  let from = 0;
  for (let open = masked.indexOf(OPEN); open !== -1; open = masked.indexOf(OPEN, from)) {
    if (inCode(ranges, open)) {
      from = open + OPEN.length;
      continue;
    }
    const found = readCall(text, open);
    if (!found) return { text, calls: [] };
    calls.push(found.call);
    spans.push([open, found.end]);
    masked = masked.slice(0, open) + masked.slice(open, found.end).replace(/[^\n]/g, ' ') + masked.slice(found.end);
    ranges = codeRanges(masked);
    from = found.end;
  }
  if (calls.length === 0) return { text, calls };
  let rest = '';
  let last = 0;
  for (const [start, end] of spans) {
    rest += text.slice(last, start);
    last = end;
  }
  return { text: (rest + text.slice(last)).trim(), calls };
}

module.exports = { toolShimPrompt, callText, parseToolShim };
