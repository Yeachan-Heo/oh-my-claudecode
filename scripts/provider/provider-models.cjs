#!/usr/bin/env node
'use strict';
// Model discovery for OpenAI-compatible endpoints. `discover` lists the model ids that a profile's base URL serves
// (GET {baseUrl}/models); `detect` looks for a local engine on its default address. A keyless profile (apiKey none) sends
// no credential. Each address gets 3 seconds. Errors go to stderr and never contain the key. A profile with a kiro model
// lists the Kiro roster (ListAvailableModels, paged by nextToken) and caches it per key and region in the state directory;
// the cache file is named by a hash of the key and region, and the key is never written.
// Exit codes: 0 done, 1 no usable answer, 2 bad configuration or arguments.
//
//   provider-models.cjs discover --profile <name> [--file <profiles file>] [--json]
//   provider-models.cjs discover --profile <name> [--file <profiles file>] --clawrouter   (ClawRouter catalog, JSON)
//   provider-models.cjs detect [--json]

const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { isKeyless, loadProfile, ProfileError, stateDirOf } = require('./lib/profile.cjs');
const { readKey } = require('./lib/settings.cjs');
const clawrouter = require('./lib/clawrouter.cjs');
const kiro = require('./lib/kiro-wire.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const { mask } = require('./lib/redact.cjs');

const PROBE_TIMEOUT_MS = 3000;
const CATALOG_TIMEOUT_MS = 10000;
const KIRO_TIMEOUT_MS = 10000;
const KIRO_RUNTIME = /^https:\/\/runtime\.([a-z]{2}(?:-[a-z0-9]+)+-\d+)\.kiro\.dev\/?$/;
// The answer of GET /models is read up to this size; a larger one is refused (an engine on a probed port cannot exhaust the memory).
const MODELS_BODY_LIMIT_BYTES = 4 * 1024 * 1024;
// C0 and C1 controls and DEL: an id with one of them would change the terminal (or the clipboard) when printed, so such an id is dropped.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
// A model id that a fetched or cached list may carry: a non-empty string without controls.
const validModelId = (id) => typeof id === 'string' && id !== '' && !CONTROL_CHARS.test(id);

// Engines on their default addresses. Ollama takes its address from OLLAMA_HOST, as Ollama itself does.
function defaultEngines(env = process.env) {
  const raw = typeof env.OLLAMA_HOST === 'string' && env.OLLAMA_HOST.trim() !== '' ? env.OLLAMA_HOST.trim() : '127.0.0.1:11434';
  // Ollama reads an empty host (":11500", "http://:11500") as all interfaces; the client side of that is the loopback address.
  const ollama = raw.replace(/^((?:[a-z][a-z0-9+.-]*:\/\/)?):/i, '$1127.0.0.1:');
  // As Ollama reads it: a value with a scheme is a URL (http defaults to 80, https to 443, other schemes to 11434); a bare host:port is http on 11434.
  const hasScheme = ollama.includes('://');
  let url;
  try {
    url = new URL(hasScheme ? ollama : `http://${ollama}`);
  } catch {
    throw new ProfileError('config', 'OLLAMA_HOST is not a host and port');
  }
  const https = url.protocol === 'https:';
  const fallbackPort = https ? 443 : hasScheme && url.protocol === 'http:' ? 80 : 11434;
  return [
    { engine: 'ollama', host: url.hostname === '0.0.0.0' ? '127.0.0.1' : url.hostname, port: url.port ? Number(url.port) : fallbackPort, ...(https ? { scheme: 'https' } : {}) },
    { engine: 'llama.cpp', host: '127.0.0.1', port: 8080 },
    { engine: 'llama.cpp', host: '127.0.0.1', port: 9931 },
    { engine: 'lm-studio', host: '127.0.0.1', port: 1234 },
  ];
}

// Reads a response body as text, at most `limit` bytes; a longer body cancels the stream and is an error.
async function readLimited(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error('the answer is larger than the limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Ids from GET {baseUrl}/models. Throws an Error whose message names the address and the reason, never the key. The credentials of an address
// move to a Basic authorization header and stay out of the URL that the messages name.
async function listModels(baseUrl, headers) {
  const target = new URL(`${baseUrl.replace(/\/+$/, '')}/models`);
  const shown = `${target.protocol}//${target.host}${target.pathname}`;
  if (target.username || target.password) {
    if (!headers.authorization) {
      headers.authorization = `Basic ${Buffer.from(`${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`).toString('base64')}`;
    }
    target.username = '';
    target.password = '';
  }
  let response;
  try {
    response = await fetch(target, { headers, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${shown}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  if (!response.ok) throw new Error(`${shown} answered ${response.status}`);
  let text;
  try {
    text = await readLimited(response, MODELS_BODY_LIMIT_BYTES);
  } catch (error) {
    throw new Error(`${shown} answer could not be read: ${error.message}`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${shown} answered something other than JSON`);
  }
  if (!body || !Array.isArray(body.data)) throw new Error(`${shown} has no data list of models`);
  return body.data.map((entry) => entry && entry.id).filter(validModelId);
}

const usesKiro = (profile) => Object.values(profile.models).some((entry) => entry && entry.wireApi === 'kiro');

// One ListAvailableModels page. The management host of the region answers; the key goes only in the Authorization header.
async function kiroListPage(region, key, body) {
  const url = `https://management.${region}.kiro.dev/`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: kiro.serviceHeaders('ListAvailableModels', key),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(KIRO_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  if (!response.ok) throw new Error(`Kiro ListAvailableModels answered ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error('Kiro ListAvailableModels answered something other than JSON');
  }
}

// A cached roster is used for a day; a missing, damaged or empty file is fetched again.
const KIRO_ROSTER_TTL_MS = 24 * 60 * 60 * 1000;
const KIRO_ROSTER_MAX_PAGES = 50;

// A cache with an id that is not a valid model id (tampered or written by another version) is not used: it is fetched again.
function cachedKiroRoster(file) {
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const age = Date.now() - Date.parse(doc.fetchedAt);
    if (Array.isArray(doc.models) && doc.models.length > 0 && doc.models.every(validModelId) && age >= 0 && age < KIRO_ROSTER_TTL_MS) return doc.models;
  } catch {
    // Not a readable roster: the caller fetches it again.
  }
  return null;
}

// The Kiro roster of a key in the profile's region: model ids from every page, cached per key and region.
async function discoverKiro(profile, env, key) {
  const match = KIRO_RUNTIME.exec(profile.baseUrl);
  if (!match) throw new ProfileError('config', 'a kiro profile needs a baseUrl of the form https://runtime.<region>.kiro.dev/');
  const region = match[1];
  const scope = createHash('sha256').update(`${key}\u0000${region}`).digest('hex').slice(0, 32);
  const dir = join(stateDirOf(profile, env), 'kiro-models');
  const file = join(dir, `${scope}.json`);
  const cached = cachedKiroRoster(file);
  if (cached) return cached;
  const ids = [];
  const seen = new Set();
  let nextToken;
  let pages = 0;
  do {
    pages += 1;
    if (pages > KIRO_ROSTER_MAX_PAGES) throw new Error(`Kiro ListAvailableModels paged more than ${KIRO_ROSTER_MAX_PAGES} times`);
    const page = await kiroListPage(region, key, { origin: kiro.KIRO_ORIGIN, ...(nextToken ? { nextToken } : {}) });
    for (const raw of Array.isArray(page.models) ? page.models : []) {
      if (raw && validModelId(raw.modelId) && !ids.includes(raw.modelId)) ids.push(raw.modelId);
    }
    nextToken = typeof page.nextToken === 'string' && page.nextToken !== '' && !seen.has(page.nextToken) ? page.nextToken : undefined;
    if (nextToken) seen.add(nextToken);
  } while (nextToken);
  if (ids.length === 0) throw new Error('Kiro ListAvailableModels answered no models');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written under a temporary name and renamed, so a killed write never leaves a truncated roster.
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ fetchedAt: new Date().toISOString(), models: ids })}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return ids;
}

// Model ids of a profile. A keyed profile sends its key through the key helper; a keyless one sends nothing.
async function discover(env, { name, file }) {
  const profile = loadProfile(env, { name, file }).profile;
  if (usesKiro(profile)) {
    const read = readKey(profile, env);
    if (read.error) throw new Error(read.error);
    return discoverKiro(profile, env, read.key);
  }
  const headers = {};
  if (!isKeyless(profile)) {
    const read = readKey(profile, env);
    if (read.error) throw new Error(read.error);
    headers.authorization = `Bearer ${read.key}`;
  }
  return listModels(profile.baseUrl, headers);
}

// Entries of the ClawRouter catalog (GET {origin}/v1/catalog) that a request can use: { id, wireApi, input }.
async function clawrouterCatalog(env, { name, file }) {
  const profile = loadProfile(env, { name, file }).profile;
  const headers = {};
  if (!isKeyless(profile)) {
    const read = readKey(profile, env);
    if (read.error) throw new Error(read.error);
    headers.authorization = `Bearer ${read.key}`;
  }
  const url = clawrouter.catalogUrl(profile.baseUrl);
  let response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${url}: ${error?.cause?.code ?? error?.name ?? 'error'}`);
  }
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error(`${url} answered something other than JSON`);
  }
  return clawrouter.catalogModels(body);
}

// The engines that answer a model list, with the models each one serves. Addresses are probed at once.
async function detect(engines) {
  const found = await Promise.all(engines.map(async (entry) => {
    const baseUrl = `${entry.scheme ?? 'http'}://${entry.host}:${entry.port}/v1`;
    try {
      return { engine: entry.engine, baseUrl, models: await listModels(baseUrl, {}) };
    } catch {
      return null;
    }
  }));
  return found.filter(Boolean);
}

// Parses the arguments of one command: flags with a value, the boolean flags, and --json.
function parseArgs(argv, valued, flags = []) {
  const args = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      args.json = true;
    } else if (flags.includes(arg)) {
      args[arg.slice(2)] = true;
    } else if (valued.includes(arg) && typeof argv[i + 1] === 'string') {
      args[arg.slice(2)] = argv[++i];
    } else {
      throw new ProfileError('config', `unknown argument: ${arg}`);
    }
  }
  return args;
}

async function main(argv, env) {
  const [command, ...rest] = argv;
  try {
    if (command === 'discover') {
      const args = parseArgs(rest, ['--profile', '--file'], ['--clawrouter']);
      if (!args.profile) throw new ProfileError('config', 'discover needs --profile NAME');
      if (args.clawrouter) {
        const entries = await clawrouterCatalog(env, { name: args.profile, file: args.file });
        process.stdout.write(`${JSON.stringify(entries)}\n`);
        return 0;
      }
      const models = await discover(env, { name: args.profile, file: args.file });
      process.stdout.write(args.json ? `${JSON.stringify(models)}\n` : models.map((id) => `${id}\n`).join(''));
      return 0;
    }
    if (command === 'detect') {
      const args = parseArgs(rest, [], []);
      const found = await detect(defaultEngines(env));
      if (args.json) process.stdout.write(`${JSON.stringify(found)}\n`);
      else for (const entry of found) process.stdout.write(`${entry.engine} ${entry.baseUrl} models=${entry.models.length}\n`);
      return 0;
    }
    throw new ProfileError('config', 'usage: provider-models.cjs discover --profile NAME [--file FILE] [--json | --clawrouter] | detect [--json]');
  } catch (error) {
    if (error instanceof ProfileError) {
      process.stderr.write(`provider-models: ${mask(error.message)}\n`);
      return error.exit;
    }
    process.stderr.write(`provider-models: ${mask(error.message)}\n`);
    return 1;
  }
}

if (require.main === module) {
  // The switches of the user's settings.json go into the environment before main reads it.
  loadUserSwitches(process.env);
  main(process.argv.slice(2), process.env).then((code) => {
    process.exitCode = code;
  });
}

module.exports = { main, discover, detect, defaultEngines, listModels };
