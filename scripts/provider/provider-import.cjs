/* global AbortSignal, Buffer, URL, __dirname, module, process, require */
'use strict';
// Provider import: a deep link (omc:// or ccr://), a manifest (https URL) or a local manifest file becomes a profile in
// providers.jsonc, or an openai-chat endpoint in endpoints.jsonc. The link, payload and manifest fields and the protocol
// names follow claude-code-router (MIT: docs/src/content/docs/en/configuration/provider-deeplink.md). The code is written
// for this repository.
//
//   node scripts/provider/provider-import.cjs <link> [--manifest URL | --file PATH]
//     [--key-env NAME | --key-file PATH | --key-slot N] [--target providers|endpoints]
//     [--opus ID] [--sonnet ID] [--haiku ID] [--yes] [--replace]
//   node scripts/provider/provider-import.cjs --file PATH --loopback --context-window N
//     [--opus ID] [--sonnet ID] [--haiku ID] [--yes] [--replace]
//
// Works only with OMC_PROVIDER_IMPORT=1. Exit codes: 0 written, 1 not confirmed, 2 refused or bad input,
// 3 off, or preview only (no terminal and no --yes). A key never comes from the input: a key field in a link, payload or
// manifest is refused, and no message prints a key value. --loopback (with --file and --context-window N) writes a profile for a local
// server that takes no key: the address must name 127.0.0.1, localhost or [::1], and the profile gets apiKey none.

const { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const { isIP } = require('node:net');
const dns = require('node:dns');
const readline = require('node:readline');
const { pathToFileURL } = require('node:url');
const { expandHome, LOOPBACK_HOSTS, loadProfile, profilesFilePath } = require('./lib/profile.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');

hardenWindowsExeSearch();

const PROTOCOLS = Object.freeze({
  anthropic_messages: null,
  openai_chat_completions: 'chat-completions',
  openai_responses: 'responses',
});
const TIERS = ['opus', 'sonnet', 'haiku'];
const KEY_FIELDS = ['api_key', 'apiKey'];
// Fields the preview lists as not imported: account usage, branding and balances are not part of a profile.
const NOT_IMPORTED = ['icon', 'source', 'account', 'usage_url', 'fetch_usage', 'usage_method', 'usage_headers', 'usage_body', 'balance', 'balance_unit', 'subscription', 'subscription_limit', 'subscription_reset', 'subscription_unit', 'subscription_window'];
const MAX_MANIFEST_BYTES = 128 * 1024;
const MANIFEST_TIMEOUT_MS = 10000;
const VALUE_FLAGS = {
  '--manifest': 'manifest',
  '--file': 'file',
  '--key-env': 'keyEnv',
  '--key-file': 'keyFile',
  '--key-slot': 'keySlot',
  '--target': 'target',
  '--opus': 'opus',
  '--sonnet': 'sonnet',
  '--haiku': 'haiku',
  '--context-window': 'contextWindow',
};
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

class ImportError extends Error {
  constructor(message, exit = 2) {
    super(message);
    this.exit = exit;
  }
}

const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const malformed = () => new ImportError('the profiles file is not valid JSONC; fix it by hand, nothing was written');

function parseArgs(argv) {
  const opts = { positional: [], target: 'providers', yes: false, replace: false, loopback: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--yes') opts.yes = true;
    else if (arg === '--replace') opts.replace = true;
    else if (arg === '--loopback') opts.loopback = true;
    else if (Object.hasOwn(VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new ImportError(`${arg} needs a value`);
      opts[VALUE_FLAGS[arg]] = value;
      i++;
    } else if (arg.startsWith('--')) throw new ImportError(`unknown option ${arg}`);
    else opts.positional.push(arg);
  }
  return opts;
}

function payloadFields(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    try {
      value = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    } catch {
      throw new ImportError('the payload is neither JSON nor base64url JSON');
    }
  }
  if (!isPlain(value)) throw new ImportError('the payload must be a JSON object');
  return { ...value };
}

function parseLink(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ImportError('the link is not a URL');
  }
  if (url.protocol !== 'omc:' && url.protocol !== 'ccr:') throw new ImportError('the link must start with omc:// or ccr://');
  if ((url.host || url.pathname.replace(/^\//, '')) !== 'provider') throw new ImportError('the link must name the provider action');
  const query = url.searchParams;
  const fields = query.has('payload') ? payloadFields(query.get('payload')) : {};
  for (const key of new Set(query.keys())) {
    if (key !== 'payload' && key !== 'models') fields[key] = query.get(key);
  }
  if (query.has('models')) fields.models = query.getAll('models');
  return fields;
}

function providerOf(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ImportError('the manifest is not JSON');
  }
  if (!isPlain(doc) || !isPlain(doc.provider)) throw new ImportError('the manifest needs a "provider" object');
  return doc.provider;
}

async function readCapped(body, limit) {
  if (!body) return '';
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new ImportError(`the manifest is larger than ${limit} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function refuseKeys(fields, origin) {
  for (const key of KEY_FIELDS) {
    if (fields[key] !== undefined) throw new ImportError(`the ${origin} carries a key (${key}); give the key with --key-env, --key-file or --key-slot`);
  }
}

// The eight 16-bit groups of an IPv6 address, with the "::" run expanded.
function ipv6Words(address) {
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((group) => parseInt(group, 16));
}

function isPrivateAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0)
      || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19));
  }
  const lower = address.toLowerCase();
  if (lower.startsWith('::ffff:')) return isIP(lower.slice(7)) !== 4 || isPrivateAddress(lower.slice(7));
  const words = ipv6Words(lower);
  const embedded = (high, low) => [high >> 8, high & 255, low >> 8, low & 255].join('.');
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address: private when that address is.
  if (words[0] === 0x64 && words[1] === 0xff9b && words.slice(2, 6).every((word) => word === 0)) return isPrivateAddress(embedded(words[6], words[7]));
  if (words[0] === 0x2002) return isPrivateAddress(embedded(words[1], words[2]));
  return lower === '::' || lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith('ff');
}

// An https address whose name (or literal IP) resolves only to public addresses.
async function checkAddress(text, label, lookupImpl) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ImportError(`${label} is not a URL`);
  }
  if (url.protocol !== 'https:') throw new ImportError(`${label} must be https`);
  if (url.username || url.password) throw new ImportError(`${label} must not carry user info`);
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new ImportError(`${label} must not name a local host`);
  let addresses;
  if (isIP(host)) {
    addresses = [{ address: host }];
  } else {
    try {
      addresses = await lookupImpl(host);
    } catch {
      throw new ImportError(`${label} name does not resolve`);
    }
  }
  if (!Array.isArray(addresses) || addresses.length === 0) throw new ImportError(`${label} name does not resolve`);
  if (addresses.some(({ address }) => isPrivateAddress(address))) throw new ImportError(`${label} points to a private, loopback or link-local address`);
}

async function fetchManifest(text, io) {
  await checkAddress(text, 'the manifest URL', io.lookupImpl);
  let response;
  try {
    response = await io.fetchImpl(text, { redirect: 'error', signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS) });
  } catch {
    throw new ImportError('the manifest could not be fetched');
  }
  if (!response.ok) throw new ImportError(`the manifest answered HTTP ${response.status}`);
  let body;
  try {
    body = await readCapped(response.body, MAX_MANIFEST_BYTES);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError('the manifest could not be fetched');
  }
  return providerOf(body);
}

function readLocal(file) {
  let size;
  try {
    size = statSync(file).size;
  } catch {
    throw new ImportError('the manifest file cannot be read');
  }
  if (size > MAX_MANIFEST_BYTES) throw new ImportError(`the manifest is larger than ${MAX_MANIFEST_BYTES} bytes`);
  return providerOf(readFileSync(file, 'utf8'));
}

async function sourceOf(opts, io) {
  const given = (opts.positional.length ? 1 : 0) + (opts.manifest !== undefined ? 1 : 0) + (opts.file !== undefined ? 1 : 0);
  if (given !== 1 || opts.positional.length > 1) throw new ImportError('give exactly one source: a link, --manifest URL or --file PATH');
  if (opts.positional.length) {
    const fields = parseLink(opts.positional[0]);
    refuseKeys(fields, 'link');
    if (fields.manifest === undefined) return { origin: 'link', fields };
    return { origin: 'manifest', fields: await fetchManifest(String(fields.manifest), io) };
  }
  if (opts.manifest !== undefined) return { origin: 'manifest', fields: await fetchManifest(opts.manifest, io) };
  return { origin: 'file', fields: readLocal(opts.file) };
}

const listOf = (value) => {
  if (value === undefined || value === null) return [];
  const items = Array.isArray(value) ? value : [value];
  if (items.some((item) => typeof item !== 'string')) throw new ImportError('models must be text');
  return items.flatMap((item) => item.split(/[,\n]/)).map((item) => item.trim()).filter(Boolean);
};

function normalize(fields, origin) {
  refuseKeys(fields, origin);
  const text = (value, field) => {
    if (typeof value !== 'string' || !value.trim()) throw new ImportError(`${field} is required`);
    return value.trim();
  };
  // The preview prints these values, and a link, payload or manifest from someone else wrote them. A control or format character
  // (CR, ESC, a bidi mark) would overwrite the line the user reads before consent, so such a value is refused.
  const shown = (value, field) => {
    if (/[\p{Cc}\p{Cf}]/u.test(value)) throw new ImportError(`${field} has a control or format character`);
    return value;
  };
  const models = listOf(fields.models).map((model) => shown(model, 'models'));
  if (models.length === 0) throw new ImportError('models: at least one model is required');
  const name = text(fields.name, 'name');
  const baseUrl = text(fields.base_url, 'base_url');
  // A URL is printable ASCII with no space (RFC 3986): an internationalised host is written in punycode, so the address line shows the host that is used.
  if (!/^[\x21-\x7e]+$/.test(baseUrl)) throw new ImportError('base_url must be printable ASCII without spaces; write an internationalised host in punycode');
  return {
    name,
    baseUrl,
    protocol: shown(text(fields.protocol, 'protocol'), 'protocol'),
    models,
    notImported: NOT_IMPORTED.filter((key) => fields[key] !== undefined),
  };
}

// The profile name: lower-case letters, digits and hyphens, from the provider name.
function slugOf(name) {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');
  if (!slug) throw new ImportError('the provider name has no letters or digits to make a profile name');
  return slug;
}

// Tiers from the models: tiered entries (opus:ID, ...), or one model for every tier, or several models with --opus and --sonnet.
function tiersOf(models, opts) {
  const flags = { opus: opts.opus, sonnet: opts.sonnet, haiku: opts.haiku };
  const tiered = models.map((model) => model.match(/^(opus|sonnet|haiku):(.+)$/));
  const tiers = {};
  if (tiered.every(Boolean)) {
    if (TIERS.some((tier) => flags[tier] !== undefined)) throw new ImportError('the models carry their tiers already; drop --opus, --sonnet and --haiku');
    for (const [, tier, id] of tiered) {
      if (tiers[tier] !== undefined) throw new ImportError(`the tier ${tier} is given twice`);
      tiers[tier] = id.trim();
    }
  } else if (tiered.some(Boolean)) {
    throw new ImportError('give every model with its tier (opus:ID, sonnet:ID, haiku:ID) or none');
  } else if (models.length === 1) {
    for (const tier of TIERS) tiers[tier] = models[0];
  } else if (TIERS.every((tier) => flags[tier] === undefined)) {
    throw new ImportError(`several models (${models.join(', ')}): give --opus, --sonnet and optionally --haiku, each one of these models`);
  }
  for (const tier of TIERS) {
    if (flags[tier] === undefined) continue;
    if (!models.includes(flags[tier])) throw new ImportError(`--${tier} ${flags[tier]} is not one of the provider's models`);
    tiers[tier] = flags[tier];
  }
  if (!tiers.opus || !tiers.sonnet) throw new ImportError('the opus and sonnet tiers need a model (--opus and --sonnet, or tiered models)');
  return tiers;
}

function keySlotOf(value) {
  if (value === undefined) throw new ImportError('--target endpoints needs --key-slot N (1 to 8)');
  if (!/^[1-8]$/.test(value)) throw new ImportError('--key-slot must be a number from 1 to 8');
  return Number(value);
}

function keySourceOf(opts) {
  if (opts.keyEnv !== undefined && opts.keyFile !== undefined) throw new ImportError('give one key source: --key-env or --key-file');
  if (opts.keyEnv !== undefined) {
    if (!ENV_NAME.test(opts.keyEnv)) throw new ImportError('--key-env needs a variable name');
    return { env: opts.keyEnv };
  }
  if (opts.keyFile !== undefined) {
    const file = resolve(expandHome(opts.keyFile));
    if (!existsSync(file)) throw new ImportError('the key file does not exist');
    return { file };
  }
  throw new ImportError('give the key source: --key-env NAME or --key-file PATH');
}

// --loopback: a local server (Ollama, llama.cpp, LM Studio) that takes no key. It needs one file source, the providers target and the
// window the server holds. Returns that window, or null without --loopback. Checked before the source is read or fetched.
function loopbackWindowOf(opts) {
  if (!opts.loopback) {
    if (opts.contextWindow !== undefined) throw new ImportError('--context-window needs --loopback');
    return null;
  }
  if (opts.positional.length || opts.manifest !== undefined || opts.file === undefined) throw new ImportError('--loopback takes only --file PATH as the source; a link or --manifest is refused');
  if (opts.target !== 'providers') throw new ImportError('--loopback writes a providers profile; drop --target endpoints');
  if (opts.keyEnv !== undefined || opts.keyFile !== undefined || opts.keySlot !== undefined) throw new ImportError('--loopback takes no key: a local server needs none; drop --key-env, --key-file and --key-slot');
  if (opts.contextWindow === undefined) throw new ImportError('--loopback needs --context-window N: the context window the server holds');
  const contextWindow = Number(opts.contextWindow);
  if (!/^[0-9]+$/.test(opts.contextWindow) || !Number.isSafeInteger(contextWindow) || contextWindow < 1) throw new ImportError('--context-window must be a whole number above 0');
  return contextWindow;
}

// The address of a local server: http or https, on a host of LOOPBACK_HOSTS, with no user info. No name is looked up.
function loopbackAddress(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ImportError('base_url is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ImportError('base_url must be http or https');
  if (url.username || url.password) throw new ImportError('base_url must not carry user info');
  if (!LOOPBACK_HOSTS.includes(url.hostname)) throw new ImportError('with --loopback base_url must name 127.0.0.1, localhost or [::1]; other addresses are refused');
}

const endpointModule = () => import(pathToFileURL(resolve(__dirname, '../lib/endpoint-profiles.mjs')).href);

async function planOf(opts, source, env, io, loopbackWindow) {
  const fields = normalize(source.fields, source.origin);
  const name = slugOf(fields.name);
  if (loopbackWindow === null) await checkAddress(fields.baseUrl, 'base_url', io.lookupImpl);
  else loopbackAddress(fields.baseUrl);
  if (!Object.hasOwn(PROTOCOLS, fields.protocol)) {
    throw new ImportError(`protocol ${fields.protocol} is not supported; OMC takes anthropic_messages, openai_chat_completions and openai_responses`);
  }
  const wireApi = PROTOCOLS[fields.protocol];
  const tiers = tiersOf(fields.models, opts);
  if (opts.target === 'endpoints') {
    if (fields.protocol !== 'openai_chat_completions') throw new ImportError('--target endpoints takes only openai_chat_completions');
    if (opts.keyEnv !== undefined || opts.keyFile !== undefined) throw new ImportError('--target endpoints takes --key-slot, not --key-env or --key-file');
    const slot = keySlotOf(opts.keySlot);
    const model = [...new Set(TIERS.map((tier) => tiers[tier]).filter(Boolean))];
    const { endpointProfilesFilePath } = await endpointModule();
    return {
      name,
      target: 'endpoints',
      file: endpointProfilesFilePath(env),
      entry: { kind: 'openai-chat', baseUrl: fields.baseUrl, model, keySlots: [slot] },
      summary: [`address: ${fields.baseUrl}`, `protocol: ${fields.protocol}`, `models: ${model.join(', ')}`, `key: slot ${slot}`],
      notImported: fields.notImported,
    };
  }
  if (opts.target !== 'providers') throw new ImportError('--target must be providers or endpoints');
  if (opts.keySlot !== undefined) throw new ImportError('--target providers takes --key-env or --key-file, not --key-slot');
  const models = {};
  for (const tier of TIERS) {
    if (tiers[tier]) models[tier] = wireApi ? { id: tiers[tier], wireApi } : { id: tiers[tier] };
  }
  const modelLine = TIERS.filter((tier) => tiers[tier]).map((tier) => `${tier}=${tiers[tier]}`).join(', ');
  const shown = [
    `address: ${fields.baseUrl}`,
    `protocol: ${fields.protocol}`,
    `wireApi: ${wireApi ?? 'anthropic (not set)'}`,
    `models: ${modelLine}`,
  ];
  if (loopbackWindow !== null) {
    return {
      name,
      target: 'providers',
      file: profilesFilePath(env),
      entry: { baseUrl: fields.baseUrl, apiKey: { none: true }, contextWindow: loopbackWindow, models },
      summary: [...shown, `window: ${loopbackWindow}`, 'key: none'],
      notImported: fields.notImported,
    };
  }
  const apiKey = keySourceOf(opts);
  return {
    name,
    target: 'providers',
    file: profilesFilePath(env),
    entry: { baseUrl: fields.baseUrl, apiKey, models },
    summary: [...shown, `key: ${apiKey.env ? `env ${apiKey.env}` : `file ${apiKey.file}`}`],
    notImported: fields.notImported,
  };
}

// Writes the entry of profile `name` into the profiles object, keeping every comment and other member. An existing
// profile is replaced with --replace. With merge, the members of that profile which the entry does not set keep their text.
function upsertProfile(text, name, entry, { replace, merge }) {
  const scanned = scanObject(text, skipSpace(text, 0));
  const profiles = scanned.members.find((member) => member.key === 'profiles');
  if (!profiles || text[profiles.valueStart] !== '{') throw new ImportError('the profiles file has no "profiles" object');
  const existing = scanObject(text, profiles.valueStart).members.find((member) => member.key === name);
  if (existing && !replace) throw new ImportError(`profile ${name} already exists; give --replace to replace it`);
  const body = existing && merge ? mergedBody(text, existing, entry) : entryBody(entry);
  return setMember(text, profiles.valueStart, name, body, '    ');
}

// Sets member `key` of the object at `open` to the text `value`: an existing member's value is replaced, and a new member
// is added after the last one.
function setMember(text, open, key, value, indent) {
  const scope = scanObject(text, open);
  const member = scope.members.find((item) => item.key === key);
  if (member) return text.slice(0, member.valueStart) + value + text.slice(member.valueEnd);
  const pair = `${JSON.stringify(key)}: ${value}`;
  const last = scope.members[scope.members.length - 1];
  if (last) return text.slice(0, last.valueEnd) + `,\n${indent}${pair}` + text.slice(last.valueEnd);
  return text.slice(0, scope.open + 1) + `\n${indent}${pair}\n${indent.slice(2)}` + text.slice(scope.open + 1);
}

function entryBody(entry) {
  return JSON.stringify(entry, null, 2).replace(/\n/g, '\n    ');
}

// The body of an existing profile: its members that the entry does not set, with their text, then the entry's members.
function mergedBody(text, existing, entry) {
  const kept = scanObject(text, existing.valueStart).members
    .filter((member) => !Object.hasOwn(entry, member.key))
    .map((member) => `${JSON.stringify(member.key)}: ${text.slice(member.valueStart, member.valueEnd)}`);
  const set = Object.entries(entry).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value, null, 2).replace(/\n/g, '\n      ')}`);
  return `{\n      ${[...kept, ...set].join(',\n      ')}\n    }`;
}

// A small scanner for JSONC objects: it finds the members of an object and the text range of each value.
function skipSpace(text, index) {
  let i = index;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text.startsWith('//', i)) {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw malformed();
      i = end + 2;
      continue;
    }
    return i;
  }
}

function stringEnd(text, index) {
  let j = index + 1;
  while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
  if (j >= text.length) throw malformed();
  return j + 1;
}

function valueEnd(text, index) {
  if (text[index] === '"') return stringEnd(text, index);
  if (text[index] === '{' || text[index] === '[') {
    let depth = 0;
    let j = index;
    while (j < text.length) {
      if (text[j] === '"') {
        j = stringEnd(text, j);
        continue;
      }
      if (text.startsWith('//', j)) {
        while (j < text.length && text[j] !== '\n') j++;
        continue;
      }
      if (text.startsWith('/*', j)) {
        const end = text.indexOf('*/', j + 2);
        if (end < 0) throw malformed();
        j = end + 2;
        continue;
      }
      if (text[j] === '{' || text[j] === '[') depth++;
      else if (text[j] === '}' || text[j] === ']') {
        depth--;
        if (depth === 0) return j + 1;
      }
      j++;
    }
    throw malformed();
  }
  let j = index;
  while (j < text.length && !/[,}\]\s]/.test(text[j]) && !text.startsWith('//', j) && !text.startsWith('/*', j)) j++;
  return j;
}

function scanObject(text, open) {
  if (text[open] !== '{') throw malformed();
  const members = [];
  let i = open + 1;
  for (;;) {
    i = skipSpace(text, i);
    if (text[i] === '}') return { open, close: i, members };
    if (text[i] !== '"') throw malformed();
    const keyEnd = stringEnd(text, i);
    const key = JSON.parse(text.slice(i, keyEnd));
    i = skipSpace(text, keyEnd);
    if (text[i] !== ':') throw malformed();
    i = skipSpace(text, i + 1);
    const start = i;
    i = valueEnd(text, i);
    members.push({ key, valueStart: start, valueEnd: i });
    i = skipSpace(text, i);
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') return { open, close: i, members };
    throw malformed();
  }
}

function writeAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

// The name of the one profile of the file, when the file names no defaultProfile and the new profile is another one; else null.
// loadProfile selects a sole profile only while there is no defaultProfile, so a second profile would end that selection.
function soleProfileNeedingDefault(current, name) {
  if (current === null) return null;
  const root = scanObject(current, skipSpace(current, 0));
  if (root.members.some((member) => member.key === 'defaultProfile')) return null;
  const profiles = root.members.find((member) => member.key === 'profiles');
  const names = scanObject(current, profiles.valueStart).members.map((member) => member.key);
  return names.length === 1 && names[0] !== name ? names[0] : null;
}

// The file a write lands in. A symbolic link keeps its link: the new text goes to the file the link points to.
function writeTargetOf(file) {
  try {
    return realpathSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ImportError('the profiles file is a dangling symbolic link, nothing was written');
    return file;
  }
}

// The names of the profiles of the file that load as the file is now. Each one must still load after the write.
function loadingProfileNames(env, file, text) {
  const root = scanObject(text, skipSpace(text, 0));
  const profiles = root.members.find((member) => member.key === 'profiles');
  return scanObject(text, profiles.valueStart).members.map((member) => member.key).filter((name) => {
    try {
      loadProfile(env, { name, file, onWarning: () => {} });
      return true;
    } catch {
      return false;
    }
  });
}

// plan.merge keeps the members of an existing profile that the entry does not set. A providers write that adds a profile
// beside the only one, in a file without defaultProfile, names that one as defaultProfile and returns its name.
async function writeProfile(plan, env, opts) {
  const file = writeTargetOf(plan.file);
  const current = existsSync(file) ? readFileSync(file, 'utf8') : null;
  let next = upsertProfile(current ?? '{\n  "profiles": {}\n}\n', plan.name, plan.entry, { replace: opts.replace, merge: plan.merge === true });
  const kept = plan.target === 'providers' ? soleProfileNeedingDefault(current, plan.name) : null;
  if (kept !== null) next = setMember(next, skipSpace(next, 0), 'defaultProfile', JSON.stringify(kept), '  ');
  // Another profile can name the replaced one (accountPool.fallbackProfile), so every profile that loads now is checked after the write.
  const others = plan.target === 'providers' && current !== null ? loadingProfileNames(env, file, current).filter((name) => name !== plan.name) : [];
  if (plan.target === 'endpoints') {
    const { parseEndpointRegistry } = await endpointModule();
    try {
      parseEndpointRegistry(next, { onWarning: () => {} });
    } catch (error) {
      throw new ImportError(`the endpoint profile does not load, nothing was written: ${error.message}`);
    }
  }
  if (current !== null) {
    copyFileSync(file, `${file}.bak`);
    chmodSync(`${file}.bak`, 0o600);
  }
  writeAtomic(file, next);
  if (plan.target === 'providers') {
    try {
      for (const name of [plan.name, ...others]) loadProfile(env, { name, file, onWarning: () => {} });
    } catch (error) {
      if (current === null) unlinkSync(file);
      else writeAtomic(file, current);
      throw new ImportError(`a profile does not load after the write, the file was restored: ${error.message}`);
    }
  }
  return kept;
}

function askOnTerminal(question) {
  return new Promise((answer) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (text) => {
      rl.close();
      answer(text);
    });
  });
}

async function runImport(argv, io) {
  const opts = parseArgs(argv);
  const loopbackWindow = loopbackWindowOf(opts);
  const source = await sourceOf(opts, io);
  const plan = await planOf(opts, source, io.env, io, loopbackWindow);
  const lines = [`profile ${plan.name} in ${plan.file}`, ...plan.summary.map((line) => `  ${line}`)];
  if (plan.notImported.length) lines.push(`  not imported: ${plan.notImported.join(', ')}`);
  io.stdout.write(`${lines.join('\n')}\n`);
  if (!opts.yes) {
    if (!io.isTTY) throw new ImportError('nothing written: give --yes to write this profile, or run on a terminal', 3);
    const answer = await io.prompt('Write this profile? [y/N] ');
    if (!/^y(es)?$/i.test(String(answer).trim())) throw new ImportError('nothing written: not confirmed', 1);
  }
  const kept = await writeProfile(plan, io.env, opts);
  io.stdout.write(`wrote ${plan.name} to ${plan.file}\n`);
  if (kept !== null) io.stdout.write(`set defaultProfile to ${kept}, so the existing profile stays the selected one\n`);
  return 0;
}

async function main(argv, deps = {}) {
  const env = deps.env ?? process.env;
  const stderr = deps.stderr ?? process.stderr;
  if (env.OMC_PROVIDER_IMPORT !== '1') {
    stderr.write('provider-import: off; set OMC_PROVIDER_IMPORT=1 to import a provider\n');
    return 3;
  }
  const io = {
    env,
    stdout: deps.stdout ?? process.stdout,
    fetchImpl: deps.fetchImpl ?? globalThis.fetch,
    lookupImpl: deps.lookupImpl ?? ((host) => dns.promises.lookup(host, { all: true, verbatim: true })),
    isTTY: deps.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    prompt: deps.prompt ?? askOnTerminal,
  };
  try {
    return await runImport(argv, io);
  } catch (error) {
    if (!(error instanceof ImportError)) throw error;
    stderr.write(`provider-import: ${error.message}\n`);
    return error.exit;
  }
}

module.exports = { main, writeProfile };

if (require.main === module) {
  // The switches of the user's settings.json go into the environment before main reads it.
  loadUserSwitches(process.env);
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`provider-import: ${error.message}\n`);
      process.exitCode = 1;
    },
  );
}
