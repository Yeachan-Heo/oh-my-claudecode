/* global Buffer, process */
// Structured result of a subagent (opt-in: OMC_AGENT_YIELD=1): the calls of agent_yield, checked against the declaration of the agent and
// recorded per agent in state/sessions/<session>/agent-yields/<agent_id>.json (see agent-result-store.mjs for the session paths).
// Ported from oh-my-pi (MIT) packages/coding-agent/src/prompts/tools/yield.md, yield-data-error-conflict.md, yield-schema-retry-hint.md,
// yield-schema-overridden.md and system/subagent-step.md (the rules and the wording of the prompts and refusals; the code is written here).
//
// A call is one of:
//   terminal  {data} or {error}                  the result of the whole assignment (no type)
//   section   {type: "name", data}               a non-terminal section that accumulates
//   result    {type: "result"}                   finalizes the sections sent since the last terminal result
//   item      {key, data} or {key, error}        one workpool item of the declaration, numbered from 1
// Never both data and error. A terminal result or a finalized result is checked against the declared output schema: a mismatch is
// refused with the failing paths, up to SCHEMA_RETRY_LIMIT refusals; after that the next call is recorded with schema_overridden.
// A section sent after a terminal result replaces that result.

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from './atomic-write.mjs';
import { agentSessionFile, sessionDirPath } from './agent-result-store.mjs';
import { maskSecrets } from './jev-mask.mjs';
import { withStateFileLockSync } from './state-lock.mjs';

export const YIELD_RECORD_DIR = 'agent-yields';
/** The declarations of Agent calls not yet matched to their subagent (see declarePending). */
export const PENDING_DIR = 'agent-declarations';
/** A pending declaration that no subagent start took in this long is dropped (the start did not happen). */
export const PENDING_TTL_MS = 2 * 60_000;
/** The longest declaration block, in bytes. */
export const DECLARATION_MAX_BYTES = 4096;
/** The fewest and the most steps of a declaration. */
export const STEPS_MIN = 2;
export const STEPS_MAX = 8;
const DEFAULT_SUBAGENT_TYPE = 'general-purpose';
const DECLARATION_BLOCK = /^```(omc-yield|omc-steps|omc-workpool)[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*$/gm;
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

/** Keywords of a declared output schema that this check enforces. Any other keyword is refused when the block is declared. */
const SCHEMA_KEYWORDS = [
  'type', 'enum', 'const', 'properties', 'required', 'additionalProperties', 'items',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'minimum', 'maximum',
];
/** Keywords that only describe the schema: they are accepted and not enforced. */
const SCHEMA_ANNOTATIONS = ['$schema', '$id', 'title', 'description', '$comment', 'default', 'examples'];
const JSON_TYPES = ['array', 'boolean', 'integer', 'null', 'number', 'object', 'string'];

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(object, name) {
  return Object.prototype.hasOwnProperty.call(object, name);
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/**
 * The reason a declared schema is outside the subset this check enforces, or undefined when every keyword is supported and well formed.
 * A declaration is checked once, so a result is never accepted against a keyword that was not enforced.
 */
function unsupportedSchemaReason(schema, pointer = '') {
  const where = pointer === '' ? 'the schema' : `the schema at ${pointer}`;
  if (!isObject(schema)) return `${where} must be a JSON object`;
  for (const key of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.includes(key) && !SCHEMA_ANNOTATIONS.includes(key)) {
      return `${where} uses "${key}", which this check does not support (supported: ${SCHEMA_KEYWORDS.join(', ')})`;
    }
  }
  const types = typeof schema.type === 'string' ? [schema.type] : schema.type;
  if (schema.type !== undefined && !(Array.isArray(types) && types.length > 0 && types.every((type) => JSON_TYPES.includes(type)))) {
    return `${where}: type must be a JSON type name (${JSON_TYPES.join(', ')}) or a non-empty list of them`;
  }
  if (schema.enum !== undefined && !Array.isArray(schema.enum)) return `${where}: enum must be an array`;
  if (schema.required !== undefined && !(Array.isArray(schema.required) && schema.required.every((name) => typeof name === 'string'))) {
    return `${where}: required must be a list of property names`;
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    return `${where}: additionalProperties must be true or false`;
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && !isNonNegativeInteger(schema[key])) return `${where}: ${key} must be a non-negative integer`;
  }
  for (const key of ['minimum', 'maximum']) {
    if (schema[key] !== undefined && !(typeof schema[key] === 'number' && Number.isFinite(schema[key]))) {
      return `${where}: ${key} must be a number`;
    }
  }
  if (schema.properties !== undefined) {
    if (!isObject(schema.properties)) return `${where}: properties must be an object`;
    for (const [name, sub] of Object.entries(schema.properties)) {
      const reason = unsupportedSchemaReason(sub, `${pointer}/properties/${escapePointer(name)}`);
      if (reason !== undefined) return reason;
    }
  }
  if (schema.items !== undefined) {
    const reason = unsupportedSchemaReason(schema.items, `${pointer}/items`);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function escapePointer(name) {
  return name.replace(/~/g, '~0').replace(/\//g, '~1');
}

function hasJsonType(value, type) {
  switch (type) {
    case 'array': return Array.isArray(value);
    case 'object': return isObject(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return false;
  }
}

/** Deep equality of two JSON values, for enum and const. */
function sameJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => hasOwn(b, key) && sameJson(a[key], b[key]));
  }
  return false;
}

/** Collects the failures of a value against a schema of the supported subset, one entry per failing keyword. */
function collectErrors(schema, value, pointer, errors) {
  const fail = (message) => errors.push({ pointer, message });
  if (schema.type !== undefined) {
    const types = typeof schema.type === 'string' ? [schema.type] : schema.type;
    if (!types.some((type) => hasJsonType(value, type))) {
      fail(`must be ${types.join(' or ')}`);
      return;
    }
  }
  if (schema.enum !== undefined && !schema.enum.some((item) => sameJson(item, value))) {
    fail('must be equal to one of the allowed values');
  }
  if (schema.const !== undefined && !sameJson(schema.const, value)) fail('must be equal to the constant');
  if (typeof value === 'string') {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) fail(`must NOT have fewer than ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && length > schema.maxLength) fail(`must NOT have more than ${schema.maxLength} characters`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) fail(`must be >= ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) fail(`must be <= ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) fail(`must NOT have fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) fail(`must NOT have more than ${schema.maxItems} items`);
    if (schema.items !== undefined) {
      value.forEach((item, index) => collectErrors(schema.items, item, `${pointer}/${index}`, errors));
    }
  }
  if (isObject(value)) {
    const properties = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!hasOwn(value, name)) errors.push({ pointer, message: `must have required property '${name}'` });
    }
    for (const [name, sub] of Object.entries(properties)) {
      if (hasOwn(value, name)) collectErrors(sub, value[name], `${pointer}/${escapePointer(name)}`, errors);
    }
    if (schema.additionalProperties === false && Object.keys(value).some((name) => !hasOwn(properties, name))) {
      fail('must NOT have additional properties');
    }
  }
}

/**
 * The reason the value fails the declared schema, or undefined when it passes. The declaration was checked against the supported subset
 * when it was made (see parseAgentDeclaration), so every keyword here is enforced.
 */
function schemaProblem(schema, value) {
  const errors = [];
  collectErrors(schema, value, '', errors);
  if (errors.length === 0) return undefined;
  const text = errors.map(({ pointer, message }) => `${pointer || '/'} ${message}`).join('; ');
  return truncateBytes(text, SCHEMA_REASON_MAX_BYTES);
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

function typeKey(subagentType) {
  if (typeof subagentType !== 'string' || subagentType.trim() === '') return DEFAULT_SUBAGENT_TYPE;
  return subagentType.trim().replace(/^oh-my-claudecode:/, '');
}

/**
 * Reads the declaration blocks of an Agent prompt: ```omc-yield``` (a JSON Schema of the terminal data), ```omc-steps``` (a JSON array of
 * 2 to 8 step texts) and ```omc-workpool``` (a JSON array of item texts). Each block is at most once and at most DECLARATION_MAX_BYTES.
 * @returns {undefined | { refusal: string } | { prompt: string, declaration: object }} undefined when the prompt has no block; the prompt with the
 *   blocks removed and the declaration; or the refusal of the Agent call.
 */
export function parseAgentDeclaration(prompt) {
  const bodies = new Map();
  let refusal;
  const rest = prompt.replace(DECLARATION_BLOCK, (match, kind, body) => {
    if (bodies.has(kind)) refusal ??= `Only one \`\`\`${kind} block is allowed in an Agent prompt.`;
    if (Buffer.byteLength(body, 'utf8') > DECLARATION_MAX_BYTES) {
      refusal ??= `The \`\`\`${kind} block is longer than ${DECLARATION_MAX_BYTES} bytes.`;
    }
    bodies.set(kind, body);
    return '';
  });
  if (bodies.size === 0 && refusal === undefined) return undefined;
  if (refusal !== undefined) return { refusal };

  const declaration = {};
  const parsed = (kind) => {
    if (!bodies.has(kind)) return undefined;
    try {
      return { value: JSON.parse(bodies.get(kind)) };
    } catch {
      return { error: `The \`\`\`${kind} block is not valid JSON.` };
    }
  };

  const yieldBlock = parsed('omc-yield');
  if (yieldBlock) {
    if (yieldBlock.error) return { refusal: yieldBlock.error };
    const schema = yieldBlock.value;
    if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
      return { refusal: 'The ```omc-yield block must be one JSON Schema object.' };
    }
    const reason = unsupportedSchemaReason(schema);
    if (reason !== undefined) {
      return { refusal: `The \`\`\`omc-yield block is not a valid JSON Schema of the supported subset: ${reason}.` };
    }
    declaration.schema = schema;
  }

  const stepsBlock = parsed('omc-steps');
  if (stepsBlock) {
    if (stepsBlock.error) return { refusal: stepsBlock.error };
    const steps = stepsBlock.value;
    if (!isStringList(steps) || steps.length < STEPS_MIN || steps.length > STEPS_MAX) {
      return { refusal: `The \`\`\`omc-steps block must be a JSON array of ${STEPS_MIN} to ${STEPS_MAX} non-empty step texts (it lists ${Array.isArray(steps) ? steps.length : 'no'} steps; the limit is ${STEPS_MAX}).` };
    }
    declaration.steps = steps;
    declaration.step = 1;
  }

  const workpoolBlock = parsed('omc-workpool');
  if (workpoolBlock) {
    if (workpoolBlock.error) return { refusal: workpoolBlock.error };
    const items = workpoolBlock.value;
    if (!isStringList(items) || items.length === 0) {
      return { refusal: 'The ```omc-workpool block must be a JSON array of one or more non-empty item texts.' };
    }
    declaration.workpool = items;
  }

  return { prompt: rest.trim(), declaration };
}

function isStringList(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '');
}

/** The text of step `index` (1-based) of a declaration: the step, and what the agent does with it. */
export function renderStep(declaration, index) {
  const total = declaration.steps.length;
  const structured = declaration.schema !== undefined || declaration.workpool !== undefined;
  const heading = `# Step ${index} of ${total}\n${declaration.steps[index - 1]}`;
  if (index === total) {
    const finish = structured ? 'your terminal agent_yield' : 'your final message';
    return `${heading}\n\nLast step: ${finish} is the result of the whole assignment and MUST cover every step.`;
  }
  return `${heading}\n\nDo ONLY this step, then end your turn with a short report. Step ${index + 1} arrives after; NEVER start it early.`;
}

/**
 * The prompt the subagent gets: the Agent prompt without its blocks, the step that is due (the first one at the call), the workpool
 * items and the schema the agent must submit with agent_yield.
 */
export function renderPrompt(prompt, declaration) {
  const parts = [prompt];
  if (declaration.steps) parts.push(renderStep(declaration, declaration.step ?? 1));
  if (declaration.workpool) {
    const items = declaration.workpool.map((text, i) => `${i + 1}. ${text}`).join('\n');
    parts.push(`Submit the workpool with agent_yield, one item per call: {"key": N, "data": ...} or {"key": N, "error": "..."}. Items:\n${items}`);
  }
  if (declaration.schema) {
    parts.push(`Your terminal agent_yield data MUST match this JSON Schema:\n\`\`\`json\n${JSON.stringify(declaration.schema, null, 2)}\n\`\`\``);
  }
  return parts.filter((part) => part !== '').join('\n\n');
}

/**
 * Saves the declaration of an Agent call, pending until the subagent that the call starts is known (its start carries the agent id).
 * @returns {void}
 */
export function declarePending(omcRoot, sessionId, subagentType, declaration) {
  const dir = sessionDirPath(omcRoot, sessionId, PENDING_DIR);
  if (dir === undefined) throw new Error('unsafe session id for a pending declaration');
  mkdirSync(dir, { recursive: true });
  // The name sorts by creation time, then by a monotonic counter of this process, so the oldest declaration comes first.
  const created = Date.now();
  const order = process.hrtime.bigint().toString().padStart(20, '0');
  const name = `${String(created).padStart(16, '0')}-${order}-${randomBytes(4).toString('hex')}.json`;
  const entry = { subagent_type: typeKey(subagentType), created_at: created, declaration };
  atomicWriteFileSync(join(dir, name), JSON.stringify(entry, null, 2));
}

/**
 * Gives a pending declaration to the subagent that starts: the oldest one of the same type that is not expired becomes the record of the
 * agent. Returns true when a record was made.
 *
 * Known limit: a SubagentStart carries no tool-use id, so the pairing is by type and creation order only. Parallel Agent calls of one type
 * with different schemas can swap their declarations, and a declaration whose Agent call was denied stays pending for PENDING_TTL_MS.
 */
export function adoptPendingDeclaration(omcRoot, sessionId, agentId, agentType) {
  const dir = sessionDirPath(omcRoot, sessionId, PENDING_DIR);
  const file = yieldRecordFile(omcRoot, sessionId, agentId);
  if (dir === undefined || file === undefined || !existsSync(dir)) return false;
  const type = typeKey(agentType);
  const locked = withStateFileLockSync(join(dir, 'adopt'), () => {
    const now = Date.now();
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({ name, entry: readJsonFile(join(dir, name)) }))
      .filter(({ entry }) => entry !== undefined);
    for (const { name, entry } of entries) {
      if (now - entry.created_at > PENDING_TTL_MS) rmSync(join(dir, name), { force: true });
    }
    const pick = entries
      .filter(({ name, entry }) => entry.subagent_type === type && now - entry.created_at <= PENDING_TTL_MS && existsSync(join(dir, name)))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))[0];
    if (pick === undefined || existsSync(file)) return false;
    mkdirSync(dirname(file), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify({ ...emptyRecord(sessionId, agentId), declaration: pick.entry.declaration }, null, 2));
    rmSync(join(dir, pick.name), { force: true });
    return true;
  });
  return locked.acquired && locked.value === true;
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * The next step of a declared agent that finished its turn: the step number moves on in its record, and the text of the step is returned.
 * Undefined when the agent has no steps left (or no record, or the record is busy: the stop then goes to the completion gate).
 */
export function advanceAgentStep(omcRoot, sessionId, agentId) {
  const file = yieldRecordFile(omcRoot, sessionId, agentId);
  if (file === undefined || !existsSync(file)) return undefined;
  const locked = withStateFileLockSync(file, () => {
    const record = readYieldRecord(file);
    const declaration = record?.declaration;
    if (!Array.isArray(declaration?.steps) || declaration.step >= declaration.steps.length) return undefined;
    const step = declaration.step + 1;
    atomicWriteFileSync(file, JSON.stringify({ ...record, declaration: { ...declaration, step } }, null, 2));
    return renderStep(declaration, step);
  });
  return locked.acquired ? locked.value : undefined;
}

/**
 * Whether the agent declared a structured result that it has not submitted: a workpool with items missing, or a schema with no terminal
 * result. An agent with no declaration, or with steps only, is never pending.
 */
export function yieldPendingOf(omcRoot, sessionId, agentId) {
  const file = yieldRecordFile(omcRoot, sessionId, agentId);
  const record = file === undefined ? undefined : readYieldRecord(file);
  const declaration = record?.declaration;
  if (!declaration) return false;
  if (Array.isArray(declaration.workpool)) return remainingKeys(record).length > 0;
  if (declaration.schema !== undefined) return !record.terminal;
  return false;
}
