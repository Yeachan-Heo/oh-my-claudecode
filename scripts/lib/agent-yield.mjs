/* global Buffer */
// Structured result of a subagent (opt-in: OMC_AGENT_YIELD=1): the calls of agent_yield, checked against the declaration of the agent and
// recorded per agent in state/sessions/<session>/agent-yields/<agent_id>.json (see agent-result-store.mjs for the session paths).
// Ported from oh-my-pi (MIT) packages/coding-agent/src/prompts/tools/yield.md, yield-data-error-conflict.md, yield-schema-retry-hint.md
// and yield-schema-overridden.md (the rules and the wording of the refusals; the code is written here).
//
// A call is one of:
//   terminal  {data} or {error}                  the result of the whole assignment (no type)
//   section   {type: "name", data}               a non-terminal section that accumulates
//   result    {type: "result"}                   finalizes the sections sent since the last terminal result
//   item      {key, data} or {key, error}        one workpool item of the declaration, numbered from 1
// Never both data and error. A terminal result or a finalized result is checked against the declared output schema: a mismatch is
// refused with the failing paths, up to SCHEMA_RETRY_LIMIT refusals; after that the next call is recorded with schema_overridden.
// A section sent after a terminal result replaces that result.

import Ajv from 'ajv';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { agentSessionFile } from './agent-result-store.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

export const YIELD_RECORD_DIR = 'agent-yields';
export const YIELD_RECORD_SCHEMA = 'omc.agent_yield.v1';
/** Refused calls that fail the declared schema before the next one is recorded with schema_overridden. */
export const SCHEMA_RETRY_LIMIT = 3;
/** The longest list of schema paths put in a refusal, in bytes. */
export const SCHEMA_REASON_MAX_BYTES = 500;

const RESULT_TYPE = 'result';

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

  if (input.type === RESULT_TYPE) {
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

/** The record file of an agent in a session, or undefined when the session or the agent id is not safe for a file name. */
export function yieldRecordFile(omcRoot, sessionId, agentId) {
  return agentSessionFile(omcRoot, sessionId, agentId, YIELD_RECORD_DIR);
}

function emptyRecord(sessionId, agentId) {
  return {
    schema: YIELD_RECORD_SCHEMA,
    session_id: sessionId,
    agent_id: agentId,
    declaration: null,
    terminal: null,
    sections: {},
    items: {},
    schema_failures: 0,
    schema_overridden: false,
  };
}

/** The record saved for an agent, or undefined when none is saved or it cannot be read. */
export function readYieldRecord(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && parsed.schema === YIELD_RECORD_SCHEMA ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function truncateBytes(text, maxBytes) {
  let out = text.length > maxBytes ? text.slice(0, maxBytes) : text;
  while (Buffer.byteLength(out, 'utf8') > maxBytes) out = out.slice(0, -1);
  return out;
}

/**
 * The reason the value fails the declared schema, or undefined when it passes or the schema cannot be compiled (a declaration with
 * an invalid schema is refused when it is declared, so a check that cannot run does not refuse the result).
 */
function schemaProblem(schema, value) {
  let validate;
  try {
    validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
  } catch {
    return undefined;
  }
  if (validate(value)) return undefined;
  const text = (validate.errors ?? []).map((error) => `${error.instancePath || '/'} ${error.message}`).join('; ');
  return truncateBytes(text || 'value does not match', SCHEMA_REASON_MAX_BYTES);
}

function accept(record, note) {
  return { record, note };
}

function refuse(record, reason) {
  return { record, refusal: reason };
}

function applyItem(record, input, shape) {
  const workpool = record.declaration?.workpool;
  if (!Array.isArray(workpool) || workpool.length === 0) {
    return refuse(record, 'no workpool is declared for this agent: send {"data": ...} without key.');
  }
  if (shape.key > workpool.length) {
    return refuse(record, `the workpool has ${workpool.length} item(s): key ${shape.key} is out of range.`);
  }
  if (record.items[String(shape.key)] !== undefined) {
    return refuse(record, `workpool item ${shape.key} is already submitted.`);
  }
  const entry = shape.failed ? { failed: true, error: input.error } : { failed: false, data: input.data };
  const next = { ...record, items: { ...record.items, [String(shape.key)]: entry } };
  const remaining = remainingKeys(next);
  return accept(next, remaining.length === 0
    ? 'Workpool complete: every item is submitted.'
    : `Remaining workpool keys: ${remaining.join(', ')}.`);
}

/** The keys of the workpool not submitted yet, in order. */
export function remainingKeys(record) {
  const count = Array.isArray(record.declaration?.workpool) ? record.declaration.workpool.length : 0;
  const keys = [];
  for (let key = 1; key <= count; key += 1) {
    if (record.items[String(key)] === undefined) keys.push(key);
  }
  return keys;
}

function applySection(record, input, shape) {
  if (shape.names.length !== 1) return refuse(record, 'send one section name per call: type is a single name.');
  const name = shape.names[0];
  // A section after a terminal result replaces that result: the sections start again.
  const base = record.terminal ? { ...record, terminal: null, sections: {} } : record;
  return accept({ ...base, sections: { ...base.sections, [name]: input.data } }, `Section ${name} recorded.`);
}

function recordTerminal(record, terminal, schemaOverridden) {
  return { ...record, terminal, sections: {}, schema_overridden: record.schema_overridden || schemaOverridden };
}

function applyTerminal(record, input, shape, declaration) {
  if (shape.kind === 'terminal' && shape.failed) {
    return accept(recordTerminal(record, { failed: true, error: input.error }, false), 'Terminal failure recorded.');
  }
  if (shape.kind === 'result' && Object.keys(record.sections).length === 0) {
    return refuse(record, 'no section was sent since the last result: send the whole result as data without type.');
  }
  const data = shape.kind === 'result' ? record.sections : input.data;
  const problem = declaration.schema === undefined ? undefined : schemaProblem(declaration.schema, data);
  if (problem === undefined) {
    return accept(recordTerminal(record, { failed: false, data }, false), 'Terminal result recorded.');
  }
  if (record.schema_failures >= SCHEMA_RETRY_LIMIT) {
    return accept(
      recordTerminal(record, { failed: false, data }, true),
      `Result recorded after ${record.schema_failures} failed attempt(s), but it fails the schema: ${problem}. The schema constraint is dropped for this result.`,
    );
  }
  const failures = record.schema_failures + 1;
  const left = SCHEMA_RETRY_LIMIT - failures;
  const retry = left === 0 ? 'this is the final retry' : `${left} retry attempt(s) remain`;
  return refuse(
    { ...record, schema_failures: failures },
    `The result does not match the output schema: ${problem}. Call agent_yield again with the corrected data; ${retry} before the schema constraint is dropped.`,
  );
}

/**
 * Applies one agent_yield call to the record of its agent. Pure: returns the record to save, and the refusal (shown to the model) or
 * the note (added to the reply) of the call.
 * @returns {{ record: object, refusal?: string, note?: string }}
 */
export function applyYield(record, input) {
  const shape = classifyYield(input);
  if (!shape.ok) return refuse(record, shape.reason);
  const declaration = record.declaration ?? {};
  const hasWorkpool = Array.isArray(declaration.workpool) && declaration.workpool.length > 0;
  if (shape.kind === 'item') return applyItem(record, input, shape);
  if (hasWorkpool) {
    return refuse(record, 'this agent submits a workpool: send one item as {"key": N, "data": ...} or {"key": N, "error": ...}.');
  }
  if (shape.kind === 'section') return applySection(record, input, shape);
  return applyTerminal(record, input, shape, declaration);
}

/**
 * The structured value of a record, as saved on the agent's result: the terminal data or error, the sections not finalized, the workpool
 * items, and whether the schema was overridden. Undefined when nothing was yielded.
 */
export function structuredOf(record) {
  if (!record) return undefined;
  const sectionNames = Object.keys(record.sections);
  const items = Object.keys(record.items);
  if (!record.terminal && sectionNames.length === 0 && items.length === 0) return undefined;
  const structured = { schema_overridden: record.schema_overridden === true };
  if (record.terminal) {
    if (record.terminal.failed) structured.error = record.terminal.error;
    else structured.data = record.terminal.data;
  }
  if (sectionNames.length > 0) structured.sections = record.sections;
  if (items.length > 0) structured.workpool = record.items;
  return structured;
}

// Every string of a value, masked for secrets: a token the model wrote into its result is not kept in the state file.
function maskLeaves(value) {
  if (typeof value === 'string') return maskSecrets(value);
  if (Array.isArray(value)) return value.map(maskLeaves);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, maskLeaves(item)]));
  }
  return value;
}

/**
 * Applies one agent_yield call to the record of its agent under the record's lock, and saves the record with the values masked.
 * @returns {{ refusal?: string, note?: string } | undefined} undefined when the call cannot be recorded (an unsafe session or agent id, or
 *   the record is busy: the caller decides whether that refuses the call).
 */
export function recordYield(omcRoot, sessionId, agentId, input) {
  const file = yieldRecordFile(omcRoot, sessionId, agentId);
  if (!file) return undefined;
  mkdirSync(dirname(file), { recursive: true });
  const locked = withStateFileLockSync(file, () => {
    const record = readYieldRecord(file) ?? emptyRecord(sessionId, agentId);
    const outcome = applyYield(record, input);
    const stored = {
      ...outcome.record,
      terminal: maskLeaves(outcome.record.terminal),
      sections: maskLeaves(outcome.record.sections),
      items: maskLeaves(outcome.record.items),
    };
    atomicWriteFileSync(file, JSON.stringify(stored, null, 2));
    return { refusal: outcome.refusal, note: outcome.note };
  });
  return locked.acquired ? locked.value : undefined;
}
