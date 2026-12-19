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
const SECTION_KEYS = ['default_preset', 'presets'];
const PRESET_KEYS = ['reference_models', 'aggregator', 'fanout', 'reference_temperature', 'aggregator_temperature', 'enabled'];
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
    aggregator_temperature: temperature(raw.aggregator_temperature, `${path}.aggregator_temperature`, fail),
    enabled: raw.enabled ?? true,
  };
}

// Normalized `moa` section. Presets are a map with free names, so the fixed-key schema tree cannot
// describe them; this rule validates the whole section. Reference profiles are checked by loadProfile,
// which knows the profile names.
function normalizeMoa(value, path, fail) {
  if (!isPlain(value)) fail(path, 'an object with default_preset and presets');
  unknownKeys(value, SECTION_KEYS, path, fail);
  const rawPresets = value.presets ?? {};
  if (!isPlain(rawPresets)) fail(`${path}.presets`, 'an object of presets');
  const presets = {};
  for (const [name, raw] of Object.entries(rawPresets)) {
    presets[name] = normalizePreset(name, raw, `${path}.presets.${name}`, fail);
  }
  let defaultPreset = null;
  if (value.default_preset !== undefined && value.default_preset !== null) {
    if (typeof value.default_preset !== 'string' || !Object.hasOwn(presets, value.default_preset)) {
      fail(`${path}.default_preset`, 'the name of a preset in presets');
    }
    defaultPreset = value.default_preset;
  }
  return { default_preset: defaultPreset, presets };
}

// Listing for `omc moa list` and the proxy's model list. Enabled only when OMC_MOA is 1.
function describePresets(profile, env = process.env) {
  const moa = profile.moa ?? { default_preset: null, presets: {} };
  const presets = Object.entries(moa.presets).map(([name, preset]) => ({
    name,
    enabled: preset.enabled,
    default: moa.default_preset === name,
    references: preset.reference_models.map((slot) => slot.model),
    aggregator: preset.aggregator.model,
    fanout: preset.fanout,
  }));
  const enabled = env.OMC_MOA === '1';
  return {
    enabled,
    presets,
    warning: 'Each request to a moa preset is billed by the aggregator provider for the whole loop: the reference calls and the aggregator call.',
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

// Key of the turn a request belongs to inside one conversation: a hash of the text of its opening user message (a user
// message without tool_result) and the number of user turns up to it. Tool iterations of one turn share the key. Null without a user turn.
function turnKeyOf(messages) {
  let turns = 0;
  let opening = null;
  for (const message of messages) {
    if (message.role !== 'user' || isToolResultMessage(message)) continue;
    turns++;
    opening = message;
  }
  if (opening === null) return null;
  const digest = createHash('sha256').update(textOf(opening.content)).digest('hex');
  return `${digest}:${turns}`;
}

// Key of the advice of a request. Advice is shared only by the requests of one session, one agent and one preset, so two
// conversations that open with the same text never read each other's advice. A request without a session header has no
// identity to share by: its key is its whole message history, so nothing is shared. Null without a user turn.
function adviceKeyOf({ preset, session, agent, messages }) {
  const turn = turnKeyOf(messages);
  if (turn === null) return null;
  if (session === null) {
    return JSON.stringify([preset, null, null, createHash('sha256').update(JSON.stringify(messages)).digest('hex')]);
  }
  return JSON.stringify([preset, session, agent ?? null, turn]);
}

const lastUserIsToolResult = (messages) => {
  const last = messages.filter((message) => message.role === 'user').at(-1);
  return last !== undefined && isToolResultMessage(last);
};

// Whether this request runs the reference models. `count` is the number of requests of the turn, this one included.
function runsReferences(fanout, count, messages) {
  if (fanout === 'per_iteration') return true;
  if (fanout.startsWith('every_n:')) return (count - 1) % Number(fanout.slice('every_n:'.length)) === 0;
  return !lastUserIsToolResult(messages); // user_turn
}

// Body of a reference call: user and assistant messages reduced to their text, no tools, no system, not streamed.
function referenceBody(body, reference, temperature) {
  const messages = [];
  for (const message of body.messages ?? []) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = textOf(message.content);
    if (text !== '') messages.push({ role: message.role, content: text });
  }
  const out = { model: reference.model, max_tokens: body.max_tokens, messages, stream: false };
  if (temperature !== null) out.temperature = temperature;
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

module.exports = {
  normalizeMoa,
  describePresets,
  presetOfModel,
  textOf,
  adviceKeyOf,
  runsReferences,
  referenceBody,
  aggregatorBody,
  adviceBlock,
  AdviceCache,
  presetModels,
};
