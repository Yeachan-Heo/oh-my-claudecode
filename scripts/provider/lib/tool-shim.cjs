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

// True when the text before a tag is inside a fenced code block or an inline code span, where a call is only an example.
function inCode(before) {
  const lineStart = before.lastIndexOf('\n') + 1;
  if ((before.slice(lineStart).match(/`/g) ?? []).length % 2 === 1) return true;
  let fenced = false;
  for (const line of before.slice(0, lineStart).split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
  }
  return fenced;
}

// The calls and the text of an answer. A tag inside code is quoted text, not a call. Any call that is not valid makes the
// whole answer plain text: calls: [] and text unchanged. The text is trimmed only when there are calls.
function parseToolShim(text) {
  const calls = [];
  const spans = [];
  // Accepted calls are blanked in masked, so their backticks and fences do not count as code around the tags after them.
  let masked = text;
  let from = 0;
  for (let open = masked.indexOf(OPEN); open !== -1; open = masked.indexOf(OPEN, from)) {
    from = open + OPEN.length;
    if (inCode(masked.slice(0, open))) continue;
    const found = readCall(text, open);
    if (!found) return { text, calls: [] };
    calls.push(found.call);
    spans.push([open, found.end]);
    masked = masked.slice(0, open) + ' '.repeat(found.end - open) + masked.slice(found.end);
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
