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

// The code of an answer: its fences and its code spans. The block containers are the blockquote, { quote: true }, and the
// list item, { col }, where col is the column its content starts at. A fence is a run of at least three backticks or
// tildes at any indentation; a backtick fence's info string has no backtick. A fence closes with a run of the same
// character, at least as long, at any indentation. A fence in a blockquote ends with the blockquote; a fence in a list
// item does not end with the item, so an unclosed one runs to the end of the text. A span is a backtick run closed by the
// next run of the same length in its paragraph; a run with no such closer is text.
const BLOCKQUOTE = /^ {0,3}> ?/;
const LIST_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])( *)/;
const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;

// The containers that open on a line, outermost first, and the position where the rest of the line begins.
function openContainers(line) {
  const containers = [];
  let pos = 0;
  for (;;) {
    const quote = BLOCKQUOTE.exec(line.slice(pos));
    if (quote) {
      containers.push({ quote: true });
      pos += quote[0].length;
      continue;
    }
    const item = LIST_ITEM.exec(line.slice(pos));
    if (!item || (item[3] === '' && item[0].length < line.length - pos)) break;
    const gap = item[3].length;
    const col = pos + item[1].length + item[2].length + (gap >= 1 && gap <= 4 ? gap : 1);
    containers.push({ col });
    pos = col;
  }
  return { containers, pos };
}

// The position where the text of a line begins inside the containers of an open fence, or null when the line has left
// a blockquote: its marker is missing. A list item line indented to its content is stepped past; a line with less
// indentation stays in the fence, so a list item does not end its fence and only a closing run ends it.
function enter(line, containers) {
  let pos = 0;
  for (const container of containers) {
    if (container.quote) {
      const quote = BLOCKQUOTE.exec(line.slice(pos));
      if (!quote) return null;
      pos += quote[0].length;
    } else if (line.slice(pos).trim() === '') {
      pos = line.length;
    } else if (/^ */.exec(line.slice(pos))[0].length >= container.col - pos) {
      pos = container.col;
    }
  }
  return pos;
}

// The fence that a line opens, or null.
function fenceOpen(rest) {
  const fence = FENCE_OPEN.exec(rest);
  if (!fence || (fence[1][0] === '`' && fence[2].includes('`'))) return null;
  return { ch: fence[1][0], len: fence[1].length };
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

// The code of a text as [start, end) ranges in order: the fenced blocks, from the opening line through the closing line
// (or to the line that leaves a blockquote, or to the end of the text), and the code spans of each paragraph.
function codeRanges(text) {
  const ranges = [];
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
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (fence) {
      const pos = enter(line, fence.containers);
      if (pos !== null) {
        const close = FENCE_CLOSE.exec(line.slice(pos));
        if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
          ranges.push([fence.start, start]);
          fence = null;
        }
        continue;
      }
      ranges.push([fence.start, lineStart]);
      fence = null;
    }
    const { containers, pos } = openContainers(line);
    const rest = line.slice(pos);
    const blank = rest.trim() === '';
    const opened = blank ? null : fenceOpen(rest);
    if (opened) {
      endPara(lineStart);
      fence = { ...opened, containers, start: lineStart };
      continue;
    }
    if (blank || containers.some((container) => !container.quote)) endPara(lineStart);
    if (!blank && para === -1) para = lineStart;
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
