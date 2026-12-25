/* global process, Buffer, fetch, URL, AbortController, setTimeout, clearTimeout, require, module, __dirname, __filename */
'use strict';
// Model metadata catalog: context, output and input token limits per model id. The source is the
// models.dev registry: a snapshot that ships with the package (model-catalog-snapshot.json, built by
// build-model-catalog.mjs) and a cache in the state directory that a background refresh writes.
// The cache wins only when its fetchedAt is newer than the snapshot's. Projection rules follow the
// models.dev registry of qwen-code (packages/core/src/models/model-catalog-refresh.ts, Apache-2.0):
// first-party providers only, agent models only (tool calls and text output), positive whole limits,
// and a key whose providers disagree on the limits has no entry.
//
// The provider catalog (second half of this file) lists provider entries that a profile can extend with `extends: "catalog:<id>"`.
// It shares the cache directory and the background refresh of the models catalog. Its update flow (a refresh from an https address,
// a file or the built-in copy, the refresh switched off by a variable) follows an idea from crush; no code is taken from it.
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { dirname, join } = require('node:path');

const MODELS_DEV_URL = 'https://models.dev/api.json';
const PROJECTION_VERSION = 1;
const SNAPSHOT_PATH = join(__dirname, 'model-catalog-snapshot.json');
const DOWNLOAD_LIMIT_BYTES = 16 * 1024 * 1024;
const REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_INTERVAL_MS = 24 * 3600 * 1000;
const LIMIT_FIELDS = Object.freeze(['context', 'output', 'input']);
// The loopback hosts of profile.cjs. profile.cjs requires this module, so the list is repeated here instead of imported.
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);

const PROVIDER_CATALOG_SCHEMA = 1;
const PROVIDER_CATALOG_LIMIT_BYTES = 1024 * 1024;
const PROVIDER_CATALOG_TIMEOUT_MS = 3000;
const PROVIDER_CATALOG_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PROVIDER_WIRE_APIS = Object.freeze(['anthropic', 'chat-completions', 'responses', 'kiro']);
const PROVIDER_FIELDS = Object.freeze(['wireApi', 'baseUrl', 'models']);
const MODEL_FIELDS = Object.freeze(['id', 'name', 'contextWindow', 'maxTokens', 'pricing']);
const PRICING_FIELDS = Object.freeze(['input', 'output', 'cacheWrite', 'cacheRead']);
// The built-in provider catalog, shipped with the package (examples/provider is in its file list).
const EMBEDDED_PROVIDER_CATALOG = join(__dirname, '..', '..', '..', 'examples', 'provider', 'catalog.json');

// models.dev providers whose token limits feed the catalog (the list of qwen-code's models.dev registry).
const MODELS_DEV_PROVIDERS = Object.freeze([
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'moonshotai',
  'zai',
  'minimax',
  'xai',
  'alibaba-cn',
  'alibaba',
  'volcengine',
]);

const catalogEnabled = (env) => env.OMC_PROVIDER_MODEL_CATALOG === '1';
const refreshEnabled = (env) => catalogEnabled(env) && env.OMC_PROVIDER_MODEL_CATALOG_REFRESH === '1';

// The registry address of the refresh. OMC_PROVIDER_MODEL_CATALOG_URL (test only) replaces models.dev only for a loopback
// http or https URL; any other value is ignored.
function refreshUrl(env) {
  const raw = typeof env.OMC_PROVIDER_MODEL_CATALOG_URL === 'string' ? env.OMC_PROVIDER_MODEL_CATALOG_URL.trim() : '';
  if (raw === '') return MODELS_DEV_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return MODELS_DEV_URL;
  }
  const http = parsed.protocol === 'http:' || parsed.protocol === 'https:';
  return http && LOOPBACK_HOSTS.includes(parsed.hostname) ? raw : MODELS_DEV_URL;
}

// Key of a model id: lower case, without the provider prefix ("zai/glm-5") and without the Claude Code
// one-million marker ("[1m]").
function catalogKey(id) {
  if (typeof id !== 'string') return null;
  let key = id.trim().toLowerCase();
  const slash = key.lastIndexOf('/');
  if (slash >= 0) key = key.slice(slash + 1);
  key = key.replace(/\[1m\]$/, '').trim();
  return key === '' ? null : key;
}

const positiveInt = (value) => (Number.isSafeInteger(value) && value > 0 ? value : undefined);

// Claude Code's one-million marker on a model id ("model[1m]"). The catalog key drops it, so it is read here.
const hasOneMillionMarker = (id) => typeof id === 'string' && /\[1m\]$/i.test(id.trim());

// The limits of one models.dev model, only the positive whole ones.
function limitsOf(model) {
  const limit = model.limit ?? {};
  const limits = {};
  const context = positiveInt(limit.context);
  const output = positiveInt(limit.output);
  const input = positiveInt(limit.input);
  if (context !== undefined) limits.context = context;
  if (output !== undefined) limits.output = output;
  if (input !== undefined) limits.input = input;
  return limits;
}

const sameLimits = (a, b) => LIMIT_FIELDS.every((field) => a[field] === b[field]);

// Projects a models.dev api.json payload onto the catalog shape. A key that first-party providers give
// different limits is left out, so an endpoint-specific number is never guessed. `conflicts` lists those keys,
// so a refresh can drop them from the bundled snapshot as well.
function projectModelsDev(api, fetchedAt, source = MODELS_DEV_URL) {
  const candidates = new Map();
  for (const provider of MODELS_DEV_PROVIDERS) {
    for (const model of Object.values(api?.[provider]?.models ?? {})) {
      if (model?.tool_call !== true || !(model.modalities?.output ?? []).includes('text')) continue;
      const key = catalogKey(model.id);
      const limits = limitsOf(model);
      if (key === null || Object.keys(limits).length === 0) continue;
      const list = candidates.get(key) ?? [];
      list.push(limits);
      candidates.set(key, list);
    }
  }
  const models = {};
  const conflicts = [];
  for (const key of [...candidates.keys()].sort()) {
    const list = candidates.get(key);
    if (list.every((limits) => sameLimits(limits, list[0]))) models[key] = list[0];
    else conflicts.push(key);
  }
  return { doc: { projectionVersion: PROJECTION_VERSION, fetchedAt, source, models }, conflicts };
}

const trimModelsDevCatalog = (api, fetchedAt, source = MODELS_DEV_URL) => projectModelsDev(api, fetchedAt, source).doc;

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

// A catalog document this projection version can read: keys in normalized form, positive whole limits, a valid stamp.
function usableCatalog(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  if (doc.projectionVersion !== PROJECTION_VERSION) return null;
  if (typeof doc.fetchedAt !== 'string' || !Number.isFinite(Date.parse(doc.fetchedAt))) return null;
  if (!doc.models || typeof doc.models !== 'object' || Array.isArray(doc.models)) return null;
  for (const [key, entry] of Object.entries(doc.models)) {
    if (catalogKey(key) !== key || !entry || typeof entry !== 'object') return null;
    for (const field of LIMIT_FIELDS) {
      if (entry[field] !== undefined && positiveInt(entry[field]) === undefined) return null;
    }
  }
  return doc;
}

function readBundledSnapshot() {
  const snapshot = usableCatalog(readJson(SNAPSHOT_PATH));
  if (!snapshot) throw new Error('the bundled model catalog snapshot is unusable');
  return snapshot;
}

const cacheFile = (stateDir) => join(stateDir, 'catalog', 'models.json');
const attemptFile = (stateDir) => join(stateDir, 'catalog', 'attempt.json');

// The newest of the stamps that is not ahead of the clock. A stamp in the future (the clock went back) counts as no stamp.
function lastStamp(stamps, now) {
  const times = stamps.filter((stamp) => typeof stamp === 'string').map((stamp) => Date.parse(stamp)).filter((time) => Number.isFinite(time) && time <= now);
  return times.length > 0 ? Math.max(...times) : undefined;
}

// The catalog a process uses: the cache when it is usable and newer than the bundled snapshot, else the snapshot.
function loadModelCatalog(stateDir) {
  const bundled = readBundledSnapshot();
  const cached = usableCatalog(readJson(cacheFile(stateDir)));
  if (cached && Date.parse(cached.fetchedAt) > Date.parse(bundled.fetchedAt)) return cached;
  return bundled;
}

// The limits of a model id in a catalog document, or undefined.
function limitsFor(doc, modelId) {
  const key = catalogKey(modelId);
  return key !== null && Object.hasOwn(doc.models, key) ? doc.models[key] : undefined;
}

// The prompt window of one catalog entry: the smaller of its context and input limits, because the provider rejects a prompt above its input
// limit. Undefined when the entry has neither.
function promptWindowOf(limits) {
  const sizes = [limits?.context, limits?.input].filter((size) => size !== undefined);
  return sizes.length > 0 ? Math.min(...sizes) : undefined;
}

// Fetches a catalog document with a deadline, a size limit and an ETag. Resolves { notModified: true } on 304 (only when an etag
// was sent), else { text, etag }. `what` names the source in error messages. Any failure, a silent upstream included, rejects;
// the timeout covers the whole download.
async function fetchBounded({ url, fetchImpl, timeoutMs, etag = null, limitBytes, redirect = 'follow', what }) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${what} did not answer in time`));
    }, timeoutMs);
  });
  try {
    const headers = etag ? { 'If-None-Match': etag } : {};
    const response = await Promise.race([fetchImpl(url, { headers, redirect, signal: controller.signal }), deadline]);
    if (response.status === 304 && etag) return { notModified: true };
    if (response.status >= 300 && response.status < 400) throw new Error(`${what} answered with a redirect, which is not followed`);
    if (!response.ok) throw new Error(`${what} answered HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length'));
    if (declared > limitBytes) throw new Error(`${what} payload is too large`);
    const text = await Promise.race([readLimited(response, limitBytes, what), deadline]);
    return { text, etag: response.headers.get('etag') };
  } finally {
    clearTimeout(timer);
  }
}

// Downloads the models.dev payload. Resolves { notModified: true } on 304 (only when an etag was sent), else { api, etag }.
async function downloadModelsDev({ url = MODELS_DEV_URL, fetchImpl = fetch, timeoutMs = REFRESH_TIMEOUT_MS, etag = null } = {}) {
  const got = await fetchBounded({ url, fetchImpl, timeoutMs, etag, limitBytes: DOWNLOAD_LIMIT_BYTES, redirect: 'follow', what: 'the model registry' });
  if (got.notModified) return got;
  return { api: JSON.parse(got.text), etag: got.etag };
}

async function readLimited(response, limitBytes, what) {
  if (!response.body) throw new Error(`${what} answered without a body`);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limitBytes) {
      await reader.cancel();
      throw new Error(`${what} payload is too large`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Atomic write: temporary file in the same directory, then rename. The file is 0600, its directory 0700.
function writeFileAtomic(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

function writeCacheAtomic(file, doc) {
  writeFileAtomic(file, `${JSON.stringify(doc)}\n`);
}

// Stamps a failed attempt, so the next start waits for the interval too. Never throws: when the stamp cannot be
// written, the next start tries again.
function recordAttempt(stateDir, now) {
  try {
    const file = attemptFile(stateDir);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ attemptedAt: new Date(now).toISOString() })}\n`, { mode: 0o600 });
  } catch {
    /* the next start tries again */
  }
}

// Refreshes the cache at most once per 24 h (a successful download or a failed attempt starts the interval),
// revalidating with the stored ETag. Never throws: the result status is fresh, revalidated, updated or failed,
// and a failure leaves the cache as it was.
async function refreshCatalog({ stateDir, url = MODELS_DEV_URL, fetchImpl = fetch, timeoutMs = REFRESH_TIMEOUT_MS, now = Date.now() }) {
  const file = cacheFile(stateDir);
  const cached = usableCatalog(readJson(file));
  const lastTry = lastStamp([cached?.fetchedAt, readJson(attemptFile(stateDir))?.attemptedAt], now);
  if (lastTry !== undefined && now - lastTry < REFRESH_INTERVAL_MS) return { status: 'fresh' };
  try {
    const etag = cached && typeof cached.etag === 'string' ? cached.etag : null;
    const got = await downloadModelsDev({ url, fetchImpl, timeoutMs, etag });
    if (got.notModified) {
      writeCacheAtomic(file, { ...cached, fetchedAt: new Date(now).toISOString() });
      return { status: 'revalidated' };
    }
    const projected = projectModelsDev(got.api, new Date(now).toISOString(), url);
    const count = Object.keys(projected.doc.models).length;
    if (count === 0) throw new Error('the model registry payload has no usable models');
    // A partial or degraded payload must not drop the models it does not list: the bundled entries stay under the payload's own.
    // A key the payload gives conflicting limits has no entry, so its bundled value is dropped as well.
    const models = { ...readBundledSnapshot().models, ...projected.doc.models };
    for (const key of projected.conflicts) delete models[key];
    writeCacheAtomic(file, { ...projected.doc, models, etag: got.etag ?? undefined });
    return { status: 'updated', models: count };
  } catch (error) {
    recordAttempt(stateDir, now);
    return { status: 'failed', reason: error.message };
  }
}

// ---- Provider catalog -----------------------------------------------------------------------------------------------------

// Raised for content that the format rules refuse. The update command exits 1 with the message.
class CatalogError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CatalogError';
  }
}

const providerBad = (path, expected) => {
  throw new CatalogError(`provider catalog field ${path}: expected ${expected}`);
};
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveWhole = (value) => Number.isSafeInteger(value) && value > 0;

// The background refresh of the provider catalog: an https address and OMC_PROVIDER_CATALOG_AUTO_UPDATE=1.
const providerRefreshEnabled = (env) => typeof env.OMC_PROVIDER_CATALOG_URL === 'string' && env.OMC_PROVIDER_CATALOG_URL.trim() !== '' && env.OMC_PROVIDER_CATALOG_AUTO_UPDATE === '1';

// An https address, or an http address for a loopback host (the local engines of the built-in catalog).
function isEndpoint(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname));
}

// The address of a catalog refresh: https only.
function isHttpsUrl(text) {
  try {
    return new URL(text).protocol === 'https:';
  } catch {
    return false;
  }
}

function onlyFields(object, allowed, path) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) providerBad(`${path}.${key}`, `a field of ${allowed.join(', ')}`);
  }
}

function validateModel(model, path) {
  if (!isObject(model)) providerBad(path, 'an object');
  onlyFields(model, MODEL_FIELDS, path);
  if (typeof model.id !== 'string' || model.id.trim() === '') providerBad(`${path}.id`, 'a non-empty model id');
  const out = { id: model.id.trim() };
  if (model.name !== undefined) {
    if (typeof model.name !== 'string' || model.name.trim() === '') providerBad(`${path}.name`, 'a non-empty name');
    out.name = model.name.trim();
  }
  for (const field of ['contextWindow', 'maxTokens']) {
    if (model[field] === undefined) continue;
    if (!positiveWhole(model[field])) providerBad(`${path}.${field}`, 'a positive whole number');
    out[field] = model[field];
  }
  if (model.pricing !== undefined) {
    if (!isObject(model.pricing)) providerBad(`${path}.pricing`, 'an object of prices');
    onlyFields(model.pricing, PRICING_FIELDS, `${path}.pricing`);
    out.pricing = {};
    for (const field of PRICING_FIELDS) {
      const price = model.pricing[field];
      if (price === undefined) continue;
      if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 1000000) providerBad(`${path}.pricing.${field}`, 'a number from 0 to 1000000');
      out.pricing[field] = price;
    }
  }
  return out;
}

function validateProvider(provider, path) {
  if (!isObject(provider)) providerBad(path, 'an object');
  onlyFields(provider, PROVIDER_FIELDS, path);
  if (!PROVIDER_WIRE_APIS.includes(provider.wireApi)) providerBad(`${path}.wireApi`, PROVIDER_WIRE_APIS.join(' | '));
  if (typeof provider.baseUrl !== 'string' || !isEndpoint(provider.baseUrl)) providerBad(`${path}.baseUrl`, 'an https URL, or an http URL for a loopback host');
  if (!Array.isArray(provider.models)) providerBad(`${path}.models`, 'an array of models');
  const seen = new Set();
  const models = provider.models.map((model, index) => {
    const checked = validateModel(model, `${path}.models.${index}`);
    if (seen.has(checked.id)) providerBad(`${path}.models.${index}.id`, 'a model id not used by another model of the provider');
    seen.add(checked.id);
    return checked;
  });
  return { wireApi: provider.wireApi, baseUrl: provider.baseUrl, models };
}

// Validates a whole catalog document and returns its normalized form. Throws CatalogError naming the first wrong field.
// Only the fields of the format are kept: a catalog never sets a key, headers, body fields, a guard, a proxy or a worker.
function validateProviderCatalog(doc) {
  if (!isObject(doc)) providerBad('document', 'an object');
  onlyFields(doc, ['schema', 'providers'], 'document');
  if (doc.schema !== PROVIDER_CATALOG_SCHEMA) providerBad('schema', String(PROVIDER_CATALOG_SCHEMA));
  if (!isObject(doc.providers)) providerBad('providers', 'an object of provider entries');
  const providers = {};
  for (const [id, provider] of Object.entries(doc.providers)) {
    if (!PROVIDER_CATALOG_ID.test(id)) providerBad(`providers.${id}`, 'an id of 1 to 64 letters, digits, _ or -');
    providers[id] = validateProvider(provider, `providers.${id}`);
  }
  return { schema: PROVIDER_CATALOG_SCHEMA, providers };
}

// The files of the provider catalog in a state directory: the entries, their metadata, the host pins, the refresh log.
function providerCatalogFiles(stateDir) {
  const dir = join(stateDir, 'catalog');
  return {
    providers: join(dir, 'providers.json'),
    meta: join(dir, 'providers.meta.json'),
    pins: join(dir, 'pins.json'),
    log: join(dir, 'refresh.log'),
  };
}

// The stored catalog, or null when there is none or it is not valid.
function readProviderCatalog(stateDir) {
  const doc = readJson(providerCatalogFiles(stateDir).providers);
  if (!doc) return null;
  try {
    return validateProviderCatalog(doc);
  } catch {
    return null;
  }
}

// The metadata of the stored provider catalog (fetchedAt, source, sha256, etag), or null.
function readProviderMeta(stateDir) {
  return readJson(providerCatalogFiles(stateDir).meta);
}

// One catalog entry as a profile reads it, or null when the catalog does not have the id.
function providerCatalogEntry(stateDir, id) {
  const stored = readProviderCatalog(stateDir);
  return stored && Object.hasOwn(stored.providers, id) ? stored.providers[id] : null;
}

// Host pins: the host a catalog provider was first used with, per provider id. A changed host stops a profile until `accept`.
function readPins(stateDir) {
  const doc = readJson(providerCatalogFiles(stateDir).pins);
  return isObject(doc) ? doc : {};
}

function writePins(stateDir, pins) {
  writeFileAtomic(providerCatalogFiles(stateDir).pins, `${JSON.stringify(pins, null, 2)}\n`);
}

// Pins the current host of a catalog provider: the step that accepts a changed address.
function acceptProviderHost(stateDir, id) {
  const entry = providerCatalogEntry(stateDir, id);
  if (!entry) throw new CatalogError(`provider "${id}" is not in the provider catalog`);
  const host = new URL(entry.baseUrl).host;
  writePins(stateDir, { ...readPins(stateDir), [id]: host });
  return host;
}

// Writes the entries and their metadata (the sha256 of the entries file, recorded and not checked on read, the source, the fetch time,
// the ETag). The document is
// validated first, so a refused one leaves the stored files as they were. models.json is not touched.
function storeProviderCatalog(stateDir, doc, { source, fetchedAt, etag = null }) {
  const valid = validateProviderCatalog(doc);
  const files = providerCatalogFiles(stateDir);
  const text = `${JSON.stringify(valid, null, 2)}\n`;
  writeFileAtomic(files.providers, text);
  const meta = { fetchedAt, source, sha256: createHash('sha256').update(text).digest('hex'), ...(etag ? { etag } : {}) };
  writeFileAtomic(files.meta, `${JSON.stringify(meta, null, 2)}\n`);
  return Object.keys(valid.providers).length;
}

// Installs the catalog from a file (or the built-in copy). Returns the number of providers stored.
function installProviderCatalog(stateDir, { file, source, now = Date.now() }) {
  if (statSync(file).size > PROVIDER_CATALOG_LIMIT_BYTES) throw new CatalogError('the provider catalog file is too large');
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new CatalogError('the provider catalog file is not JSON');
  }
  return storeProviderCatalog(stateDir, doc, { source, fetchedAt: new Date(now).toISOString() });
}

// Refreshes the stored provider catalog from an https address. Without `force`, a catalog fetched less than 24 h ago is kept and
// nothing is requested. Never throws: the result is fresh, revalidated, updated or failed, and a failure leaves the stored files as
// they were. A request sends the stored ETag and follows no redirect.
async function refreshProviderCatalog({ stateDir, url, fetchImpl = fetch, timeoutMs = PROVIDER_CATALOG_TIMEOUT_MS, now = Date.now(), force = false }) {
  const files = providerCatalogFiles(stateDir);
  const meta = readJson(files.meta);
  const stored = readProviderCatalog(stateDir) !== null;
  // Only a catalog fetched from this address counts: a file install or another address is refreshed at once, and its ETag is not sent.
  const fromThisSource = Boolean(meta) && meta.source === url;
  if (!force && stored && fromThisSource && now - Date.parse(meta.fetchedAt) < REFRESH_INTERVAL_MS) return { status: 'fresh' };
  const fetchedAt = new Date(now).toISOString();
  try {
    if (!isHttpsUrl(url)) throw new CatalogError('the provider catalog address must be https');
    const etag = stored && fromThisSource && typeof meta.etag === 'string' ? meta.etag : null;
    const got = await fetchBounded({ url, fetchImpl, timeoutMs, etag, limitBytes: PROVIDER_CATALOG_LIMIT_BYTES, redirect: 'manual', what: 'the provider catalog' });
    if (got.notModified) {
      writeFileAtomic(files.meta, `${JSON.stringify({ ...meta, fetchedAt }, null, 2)}\n`);
      return { status: 'revalidated' };
    }
    let doc;
    try {
      doc = JSON.parse(got.text);
    } catch {
      throw new CatalogError('the provider catalog is not JSON');
    }
    return { status: 'updated', providers: storeProviderCatalog(stateDir, doc, { source: url, fetchedAt, etag: got.etag }) };
  } catch (error) {
    return { status: 'failed', reason: error.message };
  }
}

// The background refresh of the provider catalog. A failure leaves one line in the refresh log of the state directory (the line is
// replaced each time); a success removes that line. The start of the session never waits for it.
async function refreshProviderCatalogLogged(stateDir, url) {
  const result = await refreshProviderCatalog({ stateDir, url });
  const log = providerCatalogFiles(stateDir).log;
  if (result.status === 'failed') writeFileAtomic(log, `${new Date().toISOString()} provider catalog refresh failed: ${result.reason}\n`);
  else rmSync(log, { force: true });
  return result;
}

// Starts the refresh in a detached child process that outlives the launcher. Nothing starts unless a switch is on: the models
// refresh (both models switches) or the provider refresh (the address and OMC_PROVIDER_CATALOG_AUTO_UPDATE=1). The models refresh
// also stays off within the interval after a failed attempt. Returns whether a child was started.
function startCatalogRefresh(env, stateDir) {
  const now = Date.now();
  const failedAt = lastStamp([readJson(attemptFile(stateDir))?.attemptedAt], now);
  const models = refreshEnabled(env) && (failedAt === undefined || now - failedAt >= REFRESH_INTERVAL_MS);
  const providers = providerRefreshEnabled(env);
  if (!models && !providers) return false;
  const tasks = [...(models ? ['models'] : []), ...(providers ? ['providers'] : [])];
  const child = spawn(process.execPath, [__filename, stateDir, ...tasks], {
    detached: true,
    stdio: 'ignore',
    env: { PATH: env.PATH, HOME: env.HOME, HTTPS_PROXY: env.HTTPS_PROXY, https_proxy: env.https_proxy, HTTP_PROXY: env.HTTP_PROXY, http_proxy: env.http_proxy, NO_PROXY: env.NO_PROXY, no_proxy: env.no_proxy, NODE_USE_ENV_PROXY: '1', NODE_EXTRA_CA_CERTS: env.NODE_EXTRA_CA_CERTS, OMC_PROVIDER_MODEL_CATALOG_URL: refreshUrl(env), OMC_PROVIDER_CATALOG_URL: providers ? env.OMC_PROVIDER_CATALOG_URL : undefined },
  });
  child.on('error', () => {});
  child.unref();
  return true;
}

module.exports = {
  MODELS_DEV_URL,
  MODELS_DEV_PROVIDERS,
  PROJECTION_VERSION,
  SNAPSHOT_PATH,
  catalogEnabled,
  refreshEnabled,
  catalogKey,
  refreshUrl,
  trimModelsDevCatalog,
  readBundledSnapshot,
  loadModelCatalog,
  limitsFor,
  promptWindowOf,
  hasOneMillionMarker,
  cacheFile,
  attemptFile,
  downloadModelsDev,
  refreshCatalog,
  PROVIDER_CATALOG_ID,
  PROVIDER_CATALOG_LIMIT_BYTES,
  PROVIDER_CATALOG_TIMEOUT_MS,
  EMBEDDED_PROVIDER_CATALOG,
  CatalogError,
  validateProviderCatalog,
  providerCatalogFiles,
  readProviderCatalog,
  readProviderMeta,
  providerCatalogEntry,
  refreshProviderCatalog,
  installProviderCatalog,
  readPins,
  writePins,
  acceptProviderHost,
  providerRefreshEnabled,
  isHttpsUrl,
  startCatalogRefresh,
};

// Detached refresh entry point: node model-catalog.cjs <stateDir> <models|providers>... Only startCatalogRefresh runs it.
if (require.main === module) {
  const stateDir = process.argv[2];
  if (!stateDir) process.exit(2);
  const tasks = process.argv.slice(3);
  const jobs = [];
  if (tasks.includes('models')) jobs.push(refreshCatalog({ stateDir, url: refreshUrl(process.env) }));
  if (tasks.includes('providers')) jobs.push(refreshProviderCatalogLogged(stateDir, process.env.OMC_PROVIDER_CATALOG_URL ?? ''));
  Promise.all(jobs).then(() => process.exit(0));
}
