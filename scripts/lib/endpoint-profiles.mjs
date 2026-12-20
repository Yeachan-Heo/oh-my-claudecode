/* global process, URL */
/**
 * Registry of named endpoint profiles for background model calls and for the Jev point.
 *
 * The file is JSONC: { "primary": name, "fallback": name, "profiles": { name: profile } }. A profile carries an
 * address, a model and the slots of the keys it may use. It never carries a key: keys live in the environment as
 * OMC_ENDPOINT_KEY_1 to OMC_ENDPOINT_KEY_8, and a profile names the slots it uses in keySlots.
 *
 * The rules (limits, the credential rules, the loopback rule) follow the design of claude-mem's OpenAI-compatible
 * profiles (Apache-2.0: docs/architecture/openai-compat-profiles.md, the presets from the Gemini, OpenRouter and
 * OpenAI-compatible provider docs). The code is written for this repository.
 */
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isLoopbackJevEndpoint } from './jev-endpoint.mjs';

const require = createRequire(import.meta.url);
const { stripJsoncComments } = require('../provider/lib/profile.cjs');

export const MAX_PROFILES = 32;
export const MAX_NAME_LENGTH = 64;
export const KEY_SLOTS = 8;
export const MAX_BATCH_SIZE = 32;

// Presets give only an address; a profile's baseUrl replaces it.
export const PRESETS = Object.freeze({
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1' },
  lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1' },
  vllm: { baseUrl: 'http://127.0.0.1:8000/v1' },
});

const KINDS = new Set(['openai-chat', 'jev']);
const KNOWN_FIELDS = new Set(['kind', 'preset', 'baseUrl', 'model', 'keySlots', 'extraBody', 'reasoningEffort', 'batchSize', 'remoteOk']);
// A key that a profile must not carry: the file rejects these, with one warning that names only the profile.
const CREDENTIAL_FIELDS = new Set(['apiKey', 'api_key', 'token', 'authorization']);
// Fields of the request body that the client sets itself; extraBody must not change them.
const REQUEST_FIELDS = new Set(['model', 'models', 'messages', 'stream', 'max_tokens', 'max_completion_tokens']);
const CREDENTIAL_KEY = /key|token|secret|authorization/i;
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

export class EndpointProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EndpointProfileError';
    this.code = code;
  }
}

/** Path of the registry file: OMC_ENDPOINT_PROFILES_FILE, else XDG config, else HOME config. Same rule as the provider profiles. */
export function endpointProfilesFilePath(env = process.env) {
  const explicit = String(env.OMC_ENDPOINT_PROFILES_FILE ?? '').trim();
  if (explicit) return resolve(explicit);
  const home = String(env.HOME ?? '').trim() || homedir();
  const configHome = String(env.XDG_CONFIG_HOME ?? '').trim() || join(home, '.config');
  return join(configHome, 'claude-omc', 'endpoints.jsonc');
}

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasControlCharacter = (text) => [...text].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);

// The address rule: https, or http for a loopback name only; no user info. The same names are accepted for http, not for keys.
function checkBaseUrl(name, text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": baseUrl is not a URL`);
  }
  if (url.username || url.password) throw new EndpointProfileError('bad_field', `endpoint profile "${name}": baseUrl must not carry user info`);
  const loopbackName = LOOPBACK_NAMES.has(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopbackName)) {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": baseUrl must be https, or http on a loopback address`);
  }
  return text.replace(/\/+$/, '');
}

function resolveProfile(name, raw, warn) {
  if (!isPlain(raw)) throw new EndpointProfileError('bad_field', `endpoint profile "${name}" must be an object`);
  for (const field of Object.keys(raw)) {
    if (CREDENTIAL_FIELDS.has(field)) warn(`endpoint profile "${name}": field ${field} ignored; keys go in OMC_ENDPOINT_KEY_<n>`);
    else if (!KNOWN_FIELDS.has(field)) warn(`endpoint profile "${name}": unknown field ${field} ignored`);
  }
  const kind = raw.kind ?? 'openai-chat';
  if (!KINDS.has(kind)) throw new EndpointProfileError('bad_field', `endpoint profile "${name}": kind must be openai-chat or jev`);
  if (raw.preset !== undefined && !Object.hasOwn(PRESETS, raw.preset)) {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": unknown preset`);
  }
  const preset = raw.preset ?? null;
  const address = raw.baseUrl ?? (preset ? PRESETS[preset].baseUrl : undefined);
  if (typeof address !== 'string') throw new EndpointProfileError('bad_field', `endpoint profile "${name}" needs baseUrl or a preset`);
  const baseUrl = checkBaseUrl(name, address);

  if (raw.model === undefined) throw new EndpointProfileError('bad_field', `endpoint profile "${name}" needs field model`);
  const models = Array.isArray(raw.model) ? raw.model : [raw.model];
  if (models.length === 0 || models.length > 8 || !models.every((m) => typeof m === 'string' && m.trim() !== '')) {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": model must be a model name or a list of 1 to 8 names`);
  }

  let keySlots = null;
  if (raw.keySlots !== undefined) {
    const ok = Array.isArray(raw.keySlots) && raw.keySlots.length > 0 && raw.keySlots.every((n) => Number.isInteger(n) && n >= 1 && n <= KEY_SLOTS);
    if (!ok || new Set(raw.keySlots).size !== raw.keySlots.length) {
      throw new EndpointProfileError('bad_field', `endpoint profile "${name}": keySlots must be unique numbers from 1 to ${KEY_SLOTS}`);
    }
    keySlots = [...raw.keySlots];
  }

  const extraBody = raw.extraBody ?? {};
  if (!isPlain(extraBody)) throw new EndpointProfileError('bad_field', `endpoint profile "${name}": extraBody must be an object`);
  for (const field of Object.keys(extraBody)) {
    if (CREDENTIAL_KEY.test(field) || REQUEST_FIELDS.has(field)) {
      throw new EndpointProfileError('bad_field', `endpoint profile "${name}": extraBody field ${field} is not allowed`);
    }
  }

  if (raw.reasoningEffort !== undefined && !(typeof raw.reasoningEffort === 'string' && /^[a-z]{1,16}$/.test(raw.reasoningEffort))) {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": reasoningEffort must be a word`);
  }
  const batchSize = raw.batchSize ?? 1;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": batchSize must be from 1 to ${MAX_BATCH_SIZE}`);
  }
  if (raw.remoteOk !== undefined && typeof raw.remoteOk !== 'boolean') {
    throw new EndpointProfileError('bad_field', `endpoint profile "${name}": remoteOk must be true or false`);
  }

  return {
    name,
    kind,
    preset,
    baseUrl,
    models,
    model: models[0],
    keySlots,
    extraBody: { ...extraBody },
    reasoningEffort: raw.reasoningEffort ?? null,
    batchSize,
    remoteOk: raw.remoteOk === true,
  };
}

/**
 * Parses the text of a registry file. Throws EndpointProfileError on a rule that is broken. `onWarning` receives a
 * text that names a profile (never a value) for a field that is ignored.
 */
export function parseEndpointRegistry(text, { onWarning } = {}) {
  const warn = onWarning ?? ((message) => process.stderr.write(`${message}\n`));
  let doc;
  try {
    doc = JSON.parse(stripJsoncComments(text));
  } catch {
    throw new EndpointProfileError('config', 'endpoint profiles file is not valid JSONC');
  }
  if (!isPlain(doc) || !isPlain(doc.profiles)) throw new EndpointProfileError('config', 'endpoint profiles file needs an object with a "profiles" object');
  const names = Object.keys(doc.profiles);
  if (names.length > MAX_PROFILES) throw new EndpointProfileError('limit', `at most ${MAX_PROFILES} endpoint profiles (found ${names.length})`);
  const profiles = {};
  for (const name of names) {
    if (name.length === 0 || name.length > MAX_NAME_LENGTH || /\s/.test(name) || hasControlCharacter(name)) {
      throw new EndpointProfileError('bad_field', `endpoint profile name must be 1 to ${MAX_NAME_LENGTH} characters without spaces or control characters`);
    }
    profiles[name] = resolveProfile(name, doc.profiles[name], warn);
  }
  for (const field of ['primary', 'fallback']) {
    if (doc[field] !== undefined && !(typeof doc[field] === 'string' && Object.hasOwn(profiles, doc[field]))) {
      throw new EndpointProfileError('missing_profile', `endpoint profile "${doc[field]}" named by ${field} is not defined`);
    }
  }
  return { primary: doc.primary ?? null, fallback: doc.fallback ?? null, profiles };
}

/** The registry of this process, or null when the file does not exist. Nothing is written. */
export function loadEndpointRegistry(env = process.env, { file, onWarning } = {}) {
  const path = file ?? endpointProfilesFilePath(env);
  if (!existsSync(path)) return null;
  return parseEndpointRegistry(readFileSync(path, 'utf8'), { onWarning });
}

/**
 * One named profile of a registry text, validated like parseEndpointRegistry validates it, or null when the name is not defined.
 * Used by the Jev selection, which needs the chosen profile only; a broken profile of another name is not its concern.
 */
export function registryProfile(text, name, { onWarning } = {}) {
  const warn = onWarning ?? ((message) => process.stderr.write(`${message}\n`));
  let doc;
  try {
    doc = JSON.parse(stripJsoncComments(text));
  } catch {
    throw new EndpointProfileError('config', 'endpoint profiles file is not valid JSONC');
  }
  if (!isPlain(doc) || !isPlain(doc.profiles) || !Object.hasOwn(doc.profiles, name)) return null;
  return resolveProfile(name, doc.profiles[name], warn);
}

/** A literal loopback address (127.0.0.1 or [::1]). `localhost` is not one: it is treated as a remote address for keys. */
export const isLoopbackEndpoint = (baseUrl) => isLoopbackJevEndpoint(baseUrl);

/** An address of this machine (127.0.0.1, localhost or [::1]): a request to it leaves no machine, so it needs no remoteOk. */
export function isLocalEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_NAMES.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The keys a profile may send, as [{ slot, value }]. A literal loopback address takes none. A profile with keySlots takes
 * those slots. A primary profile without keySlots takes the one key that is set; with two or more set it is refused
 * (key_pool_ambiguous). A fallback profile without keySlots takes none.
 */
export function keysFor(profile, env = process.env, role = 'primary') {
  const valueAt = (slot) => {
    const value = String(env[`OMC_ENDPOINT_KEY_${slot}`] ?? '').trim();
    return value ? { slot, value } : null;
  };
  if (profile.keySlots === null) {
    if (role === 'fallback') return [];
    const all = Array.from({ length: KEY_SLOTS }, (_, i) => valueAt(i + 1)).filter(Boolean);
    if (all.length >= 2) {
      throw new EndpointProfileError('key_pool_ambiguous', `endpoint profile "${profile.name}" has no keySlots and ${all.length} keys are set; name the slots in keySlots`);
    }
    return isLoopbackEndpoint(profile.baseUrl) ? [] : all;
  }
  if (isLoopbackEndpoint(profile.baseUrl)) return [];
  return profile.keySlots.map(valueAt).filter(Boolean);
}

/** The Authorization header for a profile (the first key it may send), or no header. Never logged by the callers. */
export function authorizationHeaders(profile, env = process.env, role = 'primary') {
  const [first] = keysFor(profile, env, role);
  return first ? { Authorization: `Bearer ${first.value}` } : {};
}

/**
 * The pool of a registry: [primary, fallback] as profile objects with a `role`. A fallback that is the same profile as the
 * primary (same address and key slots) is dropped with one warning; no profile fails over to itself.
 */
export function poolOf(registry, onWarning) {
  const warn = onWarning ?? ((message) => process.stderr.write(`${message}\n`));
  if (!registry?.primary) return [];
  const primary = { ...registry.profiles[registry.primary], role: 'primary' };
  const pool = [primary];
  if (registry.fallback) {
    const fallback = registry.profiles[registry.fallback];
    const same = fallback.baseUrl === primary.baseUrl && JSON.stringify(fallback.keySlots) === JSON.stringify(primary.keySlots);
    if (same) warn(`endpoint profile "${fallback.name}": fallback is the primary profile; ignored`);
    else pool.push({ ...fallback, role: 'fallback' });
  }
  return pool;
}
