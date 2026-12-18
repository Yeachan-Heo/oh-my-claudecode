'use strict';
// Mixture-of-agents presets for the provider proxy. A model id `claude-moa-<preset>` makes the proxy
// ask several reference models for advice, without tools, and then lets an aggregator model answer
// with that advice in its last user message. This module owns the shape of the `moa` profile section
// and the listing; the proxy owns the requests. Idea from the MIT-licensed Hermes Agent documentation
// (hermes-agent/apps/docs/content/en/user-guide/features/mixture-of-agents.md); no code was copied.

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

module.exports = { normalizeMoa, describePresets };
