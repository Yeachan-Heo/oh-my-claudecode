/**
 * Shape probe of tool results (OMC_PROBE_TOOL_RESPONSE=<file>): the hook appends one JSON line per call with the tool name,
 * the keys of the tool input and the shape of the result. Strings are kept as their length and a sample of at most 200
 * characters, masked with the narrow profile. At most 20 lines are written for one tool. A write error never reaches the hook.
 */

import { appendFileSync, existsSync, readFileSync } from 'node:fs';

import { maskHighConfidenceSecrets } from './jev-mask.mjs';

const MAX_ROWS_PER_TOOL = 20;
const SAMPLE_CHARS = 200;
const MAX_DEPTH = 8;

/**
 * The shape of a value: its type, and for an object its keys with their shapes, for an array its length and the shape of its
 * first item, for a string its length and a masked sample. Nesting deeper than MAX_DEPTH keeps only the type.
 */
export function toolResponseSkeleton(value, depth = 0) {
  if (value === null) return { type: 'null' };
  if (typeof value === 'string') {
    return { type: 'string', length: value.length, sample: maskHighConfidenceSecrets(value).slice(0, SAMPLE_CHARS) };
  }
  if (depth >= MAX_DEPTH) return { type: Array.isArray(value) ? 'array' : typeof value };
  if (Array.isArray(value)) {
    return { type: 'array', length: value.length, first: value.length > 0 ? toolResponseSkeleton(value[0], depth + 1) : undefined };
  }
  if (typeof value === 'object') {
    const keys = {};
    for (const key of Object.keys(value)) keys[key] = toolResponseSkeleton(value[key], depth + 1);
    return { type: 'object', keys };
  }
  return { type: typeof value };
}

// Rows already written for the tool. A line that is not JSON is none of them.
function countRowsForTool(file, toolName) {
  if (!existsSync(file)) return 0;
  let count = 0;
  for (const line of readFileSync(file, 'utf-8').split('\n')) {
    try {
      if (JSON.parse(line)?.tool_name === toolName) count++;
    } catch { /* not a row */ }
  }
  return count;
}

/**
 * Appends one probe row for the hook input `data`, unless the file already holds MAX_ROWS_PER_TOOL rows for the tool. Errors
 * are swallowed: the probe never changes what the hook answers.
 */
export function appendToolResponseProbe(file, data) {
  try {
    const toolName = String(data.tool_name || data.toolName || '');
    if (countRowsForTool(file, toolName) >= MAX_ROWS_PER_TOOL) return;
    const toolInput = data.tool_input || data.toolInput || {};
    const skeleton = toolResponseSkeleton(data.tool_response || data.toolOutput || '');
    const row = {
      tool_name: toolName,
      tool_input_keys: typeof toolInput === 'object' && !Array.isArray(toolInput) ? Object.keys(toolInput) : [],
      tool_response_type: skeleton.type,
      tool_response: skeleton,
    };
    appendFileSync(file, `${JSON.stringify(row)}\n`);
  } catch { /* the probe never breaks the hook */ }
}
