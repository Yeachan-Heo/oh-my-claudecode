#!/usr/bin/env node
/* global process, console */
/**
 * OMC text tool-call guard, Stop hook. Opt-in with OMC_TEXT_TOOLCALL_GUARD=1.
 *
 * A model without native tool calling can write a call as text. The host does not run such a
 * call, so the turn would end with a call that did nothing. This hook blocks the stop once and
 * asks the model to use the real tool. Idea from goose (Apache-2.0), tool-shim documentation;
 * the code is written for this repository.
 *
 * Boundary source: https://code.claude.com/docs/en/hooks documents Stop hooks with
 * last_assistant_message and decision:"block".
 */
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { readStdin } from './lib/stdin.mjs';

hardenWindowsExeSearch();

const HOOK_NAME = 'text-toolcall-guard';
const TEXT_MARKERS = ['<tool_call>', '<function_calls>', '<invoke name=', '[TOOL_CALLS]'];
const REASON = '[TEXT TOOL CALL GUARD] The final response writes a tool call as text. That call was not executed. '
  + 'Call the real tool through the tool interface instead of writing the call in the reply.';

function skippedByEnv() {
  if (process.env.DISABLE_OMC === '1' || process.env.DISABLE_OMC === 'true') return true;
  return (process.env.OMC_SKIP_HOOKS || '').split(',').map((s) => s.trim()).includes(HOOK_NAME);
}

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// The message without fenced code blocks and inline code spans: a call quoted as an example is not a call.
function visibleText(message) {
  const kept = [];
  let fence = null;
  for (const line of message.split('\n')) {
    const marker = /^\s*(```|~~~)/.exec(line);
    if (fence !== null) {
      if (marker && marker[1] === fence) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    kept.push(line.replace(/`[^`\n]*`/g, ' '));
  }
  return kept.join('\n');
}

// A whole line that is a call object: {"name": "...", "arguments": ...}.
function isCallLine(line) {
  const text = line.trim();
  if (!text.startsWith('{') || !text.endsWith('}')) return false;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return false;
  }
  return value !== null && typeof value === 'object' && typeof value.name === 'string' && Object.hasOwn(value, 'arguments');
}

function writesTextToolCall(message) {
  const visible = visibleText(message);
  if (TEXT_MARKERS.some((marker) => visible.includes(marker))) return true;
  return visible.split('\n').some(isCallLine);
}

async function main() {
  if (skippedByEnv() || process.env.OMC_TEXT_TOOLCALL_GUARD !== '1') {
    console.log(JSON.stringify({ suppressOutput: true }));
    return;
  }
  const input = parseObject(await readStdin());
  // A Stop hook that is already continuing from a Stop hook fails open, as workflow-drift-guard does.
  if (input.stop_hook_active === true) {
    console.log(JSON.stringify({ suppressOutput: true }));
    return;
  }
  const message = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  if (message !== '' && writesTextToolCall(message)) {
    console.log(JSON.stringify({ decision: 'block', reason: REASON }));
    return;
  }
  console.log(JSON.stringify({ suppressOutput: true }));
}

main().catch((error) => {
  console.error(`[text-toolcall-guard] ${error instanceof Error ? error.message : String(error)}`);
  console.log(JSON.stringify({ suppressOutput: true }));
});
