'use strict';
// Tool shim for a model without native tool calling (models.<tier>.toolShim, switch OMC_PROVIDER_TOOL_SHIM=1).
// The text protocol only: the prompt that describes the tools, the form of a call, and the reader of the calls in
// an answer. The translation of the request and of the answer is in wire.cjs. Pure functions, no I/O.

const SHIM_CALL = /<tool_call>([\s\S]*?)<\/tool_call>/g;

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The system text that tells the model which tools exist and how to call them.
function toolShimPrompt(tools) {
  const lines = [
    'You can call the tools listed below. To call one, write a line of this form and nothing else on it:',
    '<tool_call>{"name": "<tool name>", "arguments": {<arguments as a JSON object>}}</tool_call>',
    'The client runs the call and sends its result back in a <tool_result> block. Do not describe a call instead of making it.',
    'Tools:',
  ];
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

// The calls and the text of an answer. Any call whose JSON is not an object with a name and an object of arguments
// makes the whole answer plain text: calls: [] and text unchanged. The text is trimmed only when there are calls.
function parseToolShim(text) {
  const calls = [];
  let rest = '';
  let last = 0;
  for (const match of text.matchAll(SHIM_CALL)) {
    let value;
    try {
      value = JSON.parse(match[1]);
    } catch {
      return { text, calls: [] };
    }
    if (!isObject(value) || typeof value.name !== 'string' || value.name === '') return { text, calls: [] };
    let input = value.arguments === undefined ? {} : value.arguments;
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input);
      } catch {
        return { text, calls: [] };
      }
    }
    if (!isObject(input)) return { text, calls: [] };
    calls.push({ name: value.name, input });
    rest += text.slice(last, match.index);
    last = match.index + match[0].length;
  }
  if (calls.length === 0) return { text, calls };
  return { text: (rest + text.slice(last)).trim(), calls };
}

module.exports = { toolShimPrompt, callText, parseToolShim };
