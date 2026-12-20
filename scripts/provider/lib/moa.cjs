/* global process */
'use strict';
// Mixture-of-agents presets for the provider proxy. A model id `claude-moa-<preset>` makes the proxy
// ask several reference models for advice, without tools, and then lets an aggregator model answer
// with that advice in its last user message. This module owns the shape of the `moa` profile section
// and the listing; the proxy owns the requests. Idea from the MIT-licensed Hermes Agent documentation
// (hermes-agent/apps/docs/content/en/user-guide/features/mixture-of-agents.md); no code was copied.

const { createHash } = require('node:crypto');

const PRESET_NAME = /^[a-z0-9-]+$/;
const FANOUT_EVERY = /^every_n:[1-9][0-9]*$/;
const SECTION_KEYS = ['presets'];
const PRESET_KEYS = ['reference_models', 'aggregator', 'fanout', 'reference_temperature', 'reference_max_tokens', 'aggregator_temperature', 'enabled'];
const SLOT_KEYS = ['model', 'profile'];

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function unknownKeys(value, allowed, path, fail) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, `a known field (${allowed.join(', ')})`);
  }
}

function temperature(value, path, fail) {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2) fail(path, 'a number from 0 to 2');
  return value;
}

// Output limit of the reference calls. Without it a reference gets the client's max_tokens.
function maxTokens(value, path, fail) {
  if (value === undefined) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) fail(path, 'a whole number of 1 or more');
  return value;
}

// Fanout: an unknown value falls back to user_turn (the default), it is not an error.
function fanoutOf(value) {
  if (value === 'user_turn' || value === 'per_iteration') return value;
  if (typeof value === 'string' && FANOUT_EVERY.test(value)) return value;
  return 'user_turn';
}

function normalizePreset(name, raw, path, fail) {
  if (!PRESET_NAME.test(name)) fail(path, 'a preset name of lower case letters, digits and -');
  if (!isPlain(raw)) fail(path, 'an object with reference_models and aggregator');
  unknownKeys(raw, PRESET_KEYS, path, fail);
  if (!Array.isArray(raw.reference_models) || raw.reference_models.length === 0) {
    fail(`${path}.reference_models`, 'a non-empty array of reference models');
  }
  const references = raw.reference_models.map((slot, i) => {
    const here = `${path}.reference_models.${i}`;
    if (!isPlain(slot)) fail(here, 'an object with model and optional profile');
    unknownKeys(slot, SLOT_KEYS, here, fail);
    const model = nonEmpty(slot.model);
    if (!model) fail(`${here}.model`, 'a model id');
    const entry = { model };
    if (slot.profile !== undefined) {
      const profile = nonEmpty(slot.profile);
      if (!profile) fail(`${here}.profile`, 'a profile name');
      entry.profile = profile;
    }
    return entry;
  });
  if (!isPlain(raw.aggregator) || !nonEmpty(raw.aggregator.model)) fail(`${path}.aggregator`, 'an object with a model id');
  unknownKeys(raw.aggregator, ['model'], `${path}.aggregator`, fail);
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') fail(`${path}.enabled`, 'true or false');
  return {
    reference_models: references,
    aggregator: { model: nonEmpty(raw.aggregator.model) },
    fanout: fanoutOf(raw.fanout),
    reference_temperature: temperature(raw.reference_temperature, `${path}.reference_temperature`, fail),
    reference_max_tokens: maxTokens(raw.reference_max_tokens, `${path}.reference_max_tokens`, fail),
    aggregator_temperature: temperature(raw.aggregator_temperature, `${path}.aggregator_temperature`, fail),
    enabled: raw.enabled ?? true,
  };
}

// Normalized `moa` section. Presets are a map with free names, so the fixed-key schema tree cannot
// describe them; this rule validates the whole section. Reference profiles are checked by loadProfile,
// which knows the profile names.
function normalizeMoa(value, path, fail) {
  if (!isPlain(value)) fail(path, 'an object with presets');
  unknownKeys(value, SECTION_KEYS, path, fail);
  const rawPresets = value.presets ?? {};
  if (!isPlain(rawPresets)) fail(`${path}.presets`, 'an object of presets');
  const presets = {};
  for (const [name, raw] of Object.entries(rawPresets)) {
    presets[name] = normalizePreset(name, raw, `${path}.presets.${name}`, fail);
  }
  return { presets };
}

// Listing for `omc moa list` and the proxy's model list. Enabled only when OMC_MOA is 1.
function describePresets(profile, env = process.env) {
  const moa = profile.moa ?? { presets: {} };
  const presets = Object.entries(moa.presets).map(([name, preset]) => ({
    name,
    enabled: preset.enabled,
    references: preset.reference_models.map((slot) => slot.model),
    aggregator: preset.aggregator.model,
    fanout: preset.fanout,
  }));
  const enabled = env.OMC_MOA === '1';
  return {
    enabled,
    presets,
    warning: 'Each request to a moa preset is billed by the provider of each model it calls: the aggregator provider for the aggregator call, and the provider of each reference profile for its reference call. Each reference receives the user and assistant text of the conversation.',
  };
}

// --- requests ---------------------------------------------------------------------------------------

const MODEL_PREFIX = 'claude-moa-';
const ADVICE_CACHE_SIZE = 32;

// Preset name of a request model id, or null when the model is not a mixture-of-agents id.
function presetOfModel(model) {
  if (typeof model !== 'string' || !model.startsWith(MODEL_PREFIX)) return null;
  return model.slice(MODEL_PREFIX.length);
}

const isToolResultMessage = (message) => Array.isArray(message.content) && message.content.some((block) => block && block.type === 'tool_result');

// Text of a message content: a string as it is, or the text blocks joined by a line break.
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n');
}

// Removes one cache annotation from a message or content block, leaving nested application data (such as tool inputs)
// untouched.
function withoutCacheControl(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const copy = { ...value };
  delete copy.cache_control;
  return copy;
}

function stripBlockCacheControl(block) {
  const clean = withoutCacheControl(block);
  if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return clean;
  if (clean.type === 'tool_result') {
    if (typeof clean.content === 'string') return { ...clean, content: [{ type: 'text', text: clean.content }] };
    if (Array.isArray(clean.content)) return { ...clean, content: clean.content.map(withoutCacheControl) };
  }
  return clean;
}

function stripCacheControl(messages) {
  return messages.map((message) => {
    const clean = withoutCacheControl(message);
    if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return clean;
    // A plain string and a single text block are the same message content for hashing.
    if (typeof clean.content === 'string') return { ...clean, content: [{ type: 'text', text: clean.content }] };
    if (!Array.isArray(clean.content)) return clean;
    return { ...clean, content: clean.content.map(stripBlockCacheControl) };
  });
}

// Canonical JSON with object keys sorted at every depth, keeping array order. Two equivalent reserializations of the same
// conversation prefix must hash the same.
function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item) ?? 'null').join(',')}]`;
  if (value && typeof value === 'object') {
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const serialized = stableStringify(value[key]);
      if (serialized === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${serialized}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value);
}

// Key of the turn a request belongs to inside one conversation: a hash of the stable conversation prefix through its
// latest opening user message (a message without tool_result) and the number of user turns up to it. Tool iterations
// after that opening message share the key; different earlier context cannot reuse another turn's advice. Null without a user turn.

function turnKeyOf(messages) {
  let turns = 0;
  let openingIndex = -1;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== 'user' || isToolResultMessage(message)) continue;
    turns++;
    openingIndex = index;
  }
  if (openingIndex === -1) return null;
  const prefix = stripCacheControl(messages.slice(0, openingIndex + 1));
  const digest = createHash('sha256').update(stableStringify(prefix)).digest('hex');
  return `${digest}:${turns}`;
}

// Key of the advice of a request. Advice is shared only by the requests of one session, one agent and one preset, so two
// conversations that open with the same text never read each other's advice. A request without a session header has no
// identity to share by: it neither reads nor writes shared advice. Null without a session or a user turn.
function adviceKeyOf({ preset, session, agent, messages }) {
  if (session === null || session === undefined) return null;
  const turn = turnKeyOf(messages);
  if (turn === null) return null;
  return JSON.stringify([preset, session, agent ?? null, turn]);
}

function hasUserTurn(messages) {
  return turnKeyOf(messages) !== null;
}

const lastUserIsToolResult = (messages) => {
  const last = messages.filter((message) => message.role === 'user').at(-1);
  return last !== undefined && isToolResultMessage(last);
};

// Whether this request runs the reference models. `count` is the number of requests of the turn, this one included.
function runsReferences(fanout, count, messages) {
  if (fanout === 'per_iteration') return true;
  if (fanout.startsWith('every_n:')) return (count - 1) % Number(fanout.slice('every_n:'.length)) === 0;
  // user_turn: only the first reference run of the turn; a retried opening request reuses cached advice.
  return count === 1 && !lastUserIsToolResult(messages);
}

// Longest text kept for one tool call or tool result in a reference message. A longer one is cut and marked.
const REFERENCE_BLOCK_CAP = 2000;

const capped = (text) => (text.length > REFERENCE_BLOCK_CAP ? `${text.slice(0, REFERENCE_BLOCK_CAP)} [cut]` : text);

// A content block as text for a reference message. A tool call and a tool result keep their name and text, so a reference
// sees what the turn did and what it found.
function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.type === 'tool_use') return capped(`[tool call ${block.name}: ${JSON.stringify(block.input ?? {})}]`);
  if (block.type === 'tool_result') return capped(`[tool result: ${textOf(block.content) || '(no text)'}]`);
  return '';
}

// Body of a reference call: user and assistant messages as text (tool calls and results included, capped), no tools, no system,
// not streamed. Consecutive messages of one role are joined, and the call ends on a user message: a trailing assistant message
// would be read as a prefill.
function referenceBody(body, reference, preset) {
  const messages = [];
  for (const message of body.messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
    const text = blocks.map(blockText).filter((part) => part !== '').join('\n');
    if (text === '') continue;
    const last = messages.at(-1);
    if (last && last.role === message.role) last.content += `\n\n${text}`;
    else messages.push({ role: message.role, content: text });
  }
  while (messages.length > 0 && messages.at(-1).role !== 'user') messages.pop();
  while (messages.length > 0 && messages[0].role !== 'user') messages.shift();
  const out = { model: reference.model, max_tokens: preset.reference_max_tokens ?? body.max_tokens, messages, stream: false };
  if (preset.reference_temperature !== null) out.temperature = preset.reference_temperature;
  return out;
}

// Body of the aggregator call: the client request with the model replaced and the advice block appended as the last block
// of the last user message. Other fields, system and earlier messages stay as the client sent them, so the prompt cache prefix holds.
function aggregatorBody(body, preset, advice) {
  const out = { ...body, model: preset.aggregator.model };
  if (preset.aggregator_temperature !== null) out.temperature = preset.aggregator_temperature;
  const index = (body.messages ?? []).map((message) => message.role).lastIndexOf('user');
  if (advice !== null && index >= 0) {
    const messages = body.messages.slice();
    const message = messages[index];
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [...message.content];
    messages[index] = { ...message, content: [...blocks, { type: 'text', text: advice }] };
    out.messages = messages;
  }
  return out;
}

// Why a moa request cannot be answered, or null when it can. Every message must be an object, and the last user message must
// have text or a list of content blocks, which is what the aggregator reads. Refused before any reference call is made.
function malformedRequest(body) {
  const messages = body.messages;
  if (messages === undefined || messages === null) return null;
  const refusal = 'claude-moa-* request refused: messages must be a list of message objects, and the last user message content a string or a list of content blocks';
  if (!Array.isArray(messages) || messages.some((message) => message === null || typeof message !== 'object')) return refusal;
  const last = messages.findLast((message) => message.role === 'user');
  if (last !== undefined && typeof last.content !== 'string' && !Array.isArray(last.content)) return refusal;
  return null;
}

// The advice block: the answers of the reference models that succeeded, in preset order.
function adviceBlock(answers) {
  const parts = answers.map((answer) => `[${answer.model}]\n${answer.text}`);
  return `<moa-advice>\nAnswers of reference models to the same request. Weigh them, then answer yourself and call tools as needed.\n\n${parts.join('\n\n')}\n</moa-advice>`;
}

// Advice of recent turns, keyed by adviceKeyOf. Least recently used entries leave first.
class AdviceCache {
  constructor(size = ADVICE_CACHE_SIZE) {
    this.size = size;
    this.map = new Map();
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.size) this.map.delete(this.map.keys().next().value);
  }
}

// Model list entries of the enabled presets, appended to the upstream list.
function presetModels(profile) {
  return Object.entries(profile.moa.presets).filter(([, preset]) => preset.enabled).map(([name, preset]) => ({
    id: `${MODEL_PREFIX}${name}`,
    display_name: `MoA ${name}`,
    description: `Mixture of agents: ${preset.reference_models.length} reference model(s) advise, ${preset.aggregator.model} answers.`,
  }));
}

// Runs one reference call under its own deadline of `ms`, the per-request timeout a worker call has. `call(signal)` makes
// the call and resolves with its outcome; `signal` is aborted when the deadline passes or the client `parent` aborts. When
// the deadline passes first, the outcome is the timeout reason, the same reason a worker attempt gives. The timer is cleared
// once the call settles.
function boundReferenceCall(ms, model, parent, call) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  if (parent.aborted) abort.abort();
  parent.addEventListener('abort', stop, { once: true });
  let timer = null;
  const expired = new Promise((done) => {
    timer = setTimeout(() => {
      done({ model, text: null, reason: 'timeout' });
      abort.abort(); // after done, so the timeout outcome wins over the aborted outcome the call settles with
    }, ms);
  });
  return Promise.race([call(abort.signal), expired]).finally(() => {
    clearTimeout(timer);
    parent.removeEventListener('abort', stop);
  });
}

module.exports = {
  normalizeMoa,
  describePresets,
  presetOfModel,
  textOf,
  adviceKeyOf,
  hasUserTurn,
  runsReferences,
  referenceBody,
  aggregatorBody,
  malformedRequest,
  adviceBlock,
  AdviceCache,
  presetModels,
  boundReferenceCall,
};
