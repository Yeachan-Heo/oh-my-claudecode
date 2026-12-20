// The shape of one agent_yield call, checked alone (no state): the MCP tool imports this module statically, so it stays free of the
// state modules (atomic writes, the state lock and its native SQLite loader) that scripts/lib/agent-yield.mjs needs.

const CONFLICT_MESSAGE =
  'yield cannot contain both data and error. Resubmit exactly one outcome: `{"data": <your output>}` for success, or `{"error": "message"}` for failure.';

/**
 * Classifies the input of one agent_yield call by its shape alone.
 * @param {unknown} input the tool arguments
 * @returns {{ ok: true, kind: 'terminal'|'section'|'result'|'item', failed: boolean, names?: string[], key?: number }
 *   | { ok: false, reason: string }}
 */
export function classifyYield(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return refusalShape('yield takes an object: {"data": <your output>} or {"error": "message"}.');
  }
  const hasData = input.data !== undefined;
  const hasError = input.error !== undefined;
  if (hasData && hasError) return refusalShape(CONFLICT_MESSAGE);

  if (input.key !== undefined) {
    if (!Number.isInteger(input.key) || input.key < 1) {
      return refusalShape('key is the 1-based number of a workpool item.');
    }
    if (input.type !== undefined) return refusalShape('a workpool item takes no type: send {"key": N, "data": ...}.');
    if (!hasData && !hasError) return refusalShape(`workpool item ${input.key} needs data or error.`);
    return { ok: true, kind: 'item', failed: hasError, key: input.key };
  }

  if (input.type === 'result') {
    if (hasData || hasError) {
      return refusalShape('type "result" finalizes the sections and takes no data or error. Send the whole result as data without type.');
    }
    return { ok: true, kind: 'result', failed: false };
  }

  if (input.type !== undefined) {
    const names = typeof input.type === 'string' ? [input.type] : input.type;
    const valid = Array.isArray(names) && names.length > 0 && names.every((name) => typeof name === 'string' && name.length > 0);
    if (!valid) return refusalShape('type is a field name or a non-empty array of field names.');
    if (hasError) return refusalShape('a section takes data; a failure is a terminal yield with error and no type.');
    if (!hasData) return refusalShape(`section ${names.join(', ')} needs data.`);
    return { ok: true, kind: 'section', failed: false, names };
  }

  if (!hasData && !hasError) {
    return refusalShape('yield needs data or error: {"data": <your output>} for success, or {"error": "message"} for failure.');
  }
  return { ok: true, kind: 'terminal', failed: hasError };
}

function refusalShape(reason) {
  return { ok: false, reason };
}
