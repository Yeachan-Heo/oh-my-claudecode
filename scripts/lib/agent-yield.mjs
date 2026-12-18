// Structured result of a subagent (opt-in: OMC_AGENT_YIELD=1): the shape of one agent_yield call.
// Ported from oh-my-pi (MIT) packages/coding-agent/src/prompts/tools/yield.md and yield-data-error-conflict.md
// (the wording of the refusals and the section and workpool rules; the code is written here).
//
// A call is one of:
//   terminal  {data} or {error}                       the result of the whole assignment (no type)
//   section   {type: [names...] | "name", data}        a non-terminal section that accumulates
//   result    {type: "result"}                         finalizes the sections sent since the last terminal result
//   item      {key, data} or {key, error}              one workpool item, numbered from 1
// Never both data and error. Nothing here reads state: the PreToolUse hook (scripts/pre-tool-enforcer.mjs) decides
// whether a valid call is accepted in its order.

export const YIELD_RESULT_TYPE = 'result';

const CONFLICT_MESSAGE =
  'yield cannot contain both data and error. Resubmit exactly one outcome: `{"data": <your output>}` for success, or `{"error": "message"}` for failure.';

function refuse(reason) {
  return { ok: false, reason };
}

/**
 * Classifies the input of one agent_yield call by its shape alone.
 * @param {unknown} input the tool arguments
 * @returns {{ ok: true, kind: 'terminal'|'section'|'result'|'item', failed: boolean, names?: string[], key?: number }
 *   | { ok: false, reason: string }}
 */
export function classifyYield(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return refuse('yield takes an object: {"data": <your output>} or {"error": "message"}.');
  }
  const hasData = input.data !== undefined;
  const hasError = input.error !== undefined;
  if (hasData && hasError) return refuse(CONFLICT_MESSAGE);

  if (input.key !== undefined) {
    if (!Number.isInteger(input.key) || input.key < 1) {
      return refuse('key is the 1-based number of a workpool item.');
    }
    if (input.type !== undefined) return refuse('a workpool item takes no type: send {"key": N, "data": ...}.');
    if (!hasData && !hasError) return refuse(`workpool item ${input.key} needs data or error.`);
    return { ok: true, kind: 'item', failed: hasError, key: input.key };
  }

  if (input.type === YIELD_RESULT_TYPE) {
    if (hasData || hasError) {
      return refuse('type "result" finalizes the sections and takes no data or error. Send the whole result as data without type.');
    }
    return { ok: true, kind: 'result', failed: false };
  }

  if (input.type !== undefined) {
    const names = typeof input.type === 'string' ? [input.type] : input.type;
    const valid = Array.isArray(names) && names.length > 0 && names.every((name) => typeof name === 'string' && name.length > 0);
    if (!valid) return refuse('type is a field name or a non-empty array of field names.');
    if (hasError) return refuse('a section takes data; a failure is a terminal yield with error and no type.');
    if (!hasData) return refuse(`section ${names.join(', ')} needs data.`);
    return { ok: true, kind: 'section', failed: false, names };
  }

  if (!hasData && !hasError) {
    return refuse('yield needs data or error: {"data": <your output>} for success, or {"error": "message"} for failure.');
  }
  return { ok: true, kind: 'terminal', failed: hasError };
}
