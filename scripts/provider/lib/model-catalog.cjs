/* global process, Buffer, fetch, AbortController, setTimeout, clearTimeout, require, module, __dirname, __filename */
'use strict';
// Model metadata catalog: context, output and input token limits per model id. The source is the
// models.dev registry: a snapshot that ships with the package (model-catalog-snapshot.json, built by
// build-model-catalog.mjs) and a cache in the state directory that a background refresh writes.
// The cache wins only when its fetchedAt is newer than the snapshot's. Projection rules follow the
// models.dev registry of qwen-code (packages/core/src/models/model-catalog-refresh.ts, Apache-2.0):
// first-party providers only, agent models only (tool calls and text output), positive whole limits,
// and a key whose providers disagree on the limits has no entry.
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { dirname, join } = require('node:path');

const MODELS_DEV_URL = 'https://models.dev/api.json';
const PROJECTION_VERSION = 1;
const SNAPSHOT_PATH = join(__dirname, 'model-catalog-snapshot.json');
const DOWNLOAD_LIMIT_BYTES = 16 * 1024 * 1024;
const REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_INTERVAL_MS = 24 * 3600 * 1000;
const LIMIT_FIELDS = Object.freeze(['context', 'output', 'input']);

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

// Key of a model id: lower case, without the provider prefix ("zai/glm-5") and without the Claude Code
// one-million marker ("[1m]").
function catalogKey(id) {
  if (typeof id !== 'string') return null;
  let key = id.trim().toLowerCase();
  const slash = key.lastIndexOf('/');
  if (slash >= 0) key = key.slice(slash + 1);
  key = key.replace(/\[1m\]$/, '');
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

// The limits of each catalog key from the first-party providers: a list per key, one entry per provider model.
function candidatesOf(api) {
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
  return candidates;
}

// Keys whose first-party providers give different limits. Such a key has no catalog entry, and no bundled entry either.
function conflictingKeys(api) {
  const candidates = candidatesOf(api);
  return [...candidates.keys()].filter((key) => !candidates.get(key).every((limits) => sameLimits(limits, candidates.get(key)[0]))).sort();
}

// Projects a models.dev api.json payload onto the catalog shape. A key that first-party providers give
// different limits is left out, so an endpoint-specific number is never guessed.
function trimModelsDevCatalog(api, fetchedAt, source = MODELS_DEV_URL) {
  const candidates = candidatesOf(api);
  const models = {};
  for (const key of [...candidates.keys()].sort()) {
    const list = candidates.get(key);
    if (list.every((limits) => sameLimits(limits, list[0]))) models[key] = list[0];
  }
  return { projectionVersion: PROJECTION_VERSION, fetchedAt, source, models };
}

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

// Downloads the models.dev payload. Resolves { notModified: true } on 304 (only when an etag was sent),
// else { api, etag }. Any failure, a silent upstream included, rejects; the timeout covers the whole download.
async function downloadModelsDev({ url = MODELS_DEV_URL, fetchImpl = fetch, timeoutMs = REFRESH_TIMEOUT_MS, etag = null } = {}) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('the model registry did not answer in time'));
    }, timeoutMs);
  });
  try {
    const headers = etag ? { 'If-None-Match': etag } : {};
    const response = await Promise.race([fetchImpl(url, { headers, signal: controller.signal }), deadline]);
    if (response.status === 304 && etag) return { notModified: true };
    if (!response.ok) throw new Error(`the model registry answered HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length'));
    if (declared > DOWNLOAD_LIMIT_BYTES) throw new Error('the model registry payload is too large');
    const text = await Promise.race([readLimited(response), deadline]);
    return { api: JSON.parse(text), etag: response.headers.get('etag') };
  } finally {
    clearTimeout(timer);
  }
}

async function readLimited(response) {
  if (!response.body) throw new Error('the model registry answered without a body');
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > DOWNLOAD_LIMIT_BYTES) {
      await reader.cancel();
      throw new Error('the model registry payload is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Atomic write: temporary file in the same directory, then rename.
function writeCacheAtomic(file, doc) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// Refreshes the cache at most once per 24 h, revalidating with the stored ETag. Never throws: the
// result status is fresh, revalidated, updated or failed, and a failure leaves the cache as it was.
async function refreshCatalog({ stateDir, url = MODELS_DEV_URL, fetchImpl = fetch, timeoutMs = REFRESH_TIMEOUT_MS, now = Date.now() }) {
  const file = cacheFile(stateDir);
  const cached = usableCatalog(readJson(file));
  if (cached && now - Date.parse(cached.fetchedAt) < REFRESH_INTERVAL_MS) return { status: 'fresh' };
  try {
    const etag = cached && typeof cached.etag === 'string' ? cached.etag : null;
    const got = await downloadModelsDev({ url, fetchImpl, timeoutMs, etag });
    if (got.notModified) {
      writeCacheAtomic(file, { ...cached, fetchedAt: new Date(now).toISOString() });
      return { status: 'revalidated' };
    }
    const projected = trimModelsDevCatalog(got.api, new Date(now).toISOString(), url);
    const count = Object.keys(projected.models).length;
    if (count === 0) throw new Error('the model registry payload has no usable models');
    // A partial or degraded payload must not drop the models it does not list: the bundled entries stay under the payload's own.
    // A key that the payload's providers disagree on loses its bundled entry too, so no stale limit survives.
    const bundled = { ...readBundledSnapshot().models };
    for (const key of conflictingKeys(got.api)) delete bundled[key];
    const merged = { ...projected, models: { ...bundled, ...projected.models } };
    writeCacheAtomic(file, { ...merged, etag: got.etag ?? undefined });
    return { status: 'updated', models: count };
  } catch (error) {
    recordFailedAttempt(stateDir, now);
    return { status: 'failed', reason: error.message };
  }
}

// Where a failed refresh is stamped. The launch does not start another refresh within the interval after a failure.
const attemptFile = (stateDir) => join(stateDir, 'catalog', 'refresh-attempt.json');

// Stamps a failed refresh. A stamp that cannot be written costs only the throttle, never the refresh result.
function recordFailedAttempt(stateDir, now) {
  try {
    writeCacheAtomic(attemptFile(stateDir), { failedAt: new Date(now).toISOString() });
  } catch {
    // The throttle is a hint only.
  }
}

// True when a refresh failed less than REFRESH_INTERVAL_MS before now.
function failedRecently(stateDir, now) {
  const failed = readJson(attemptFile(stateDir));
  return failed !== null && typeof failed.failedAt === 'string' && now - Date.parse(failed.failedAt) < REFRESH_INTERVAL_MS;
}

// The variables of the detached refresh: its own, and the proxy settings that fetch reads (fetch takes a proxy only with NODE_USE_ENV_PROXY).
const REFRESH_ENV = Object.freeze(['PATH', 'HOME', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy']);
function refreshEnvOf(env) {
  const out = {};
  for (const name of REFRESH_ENV) if (env[name] !== undefined) out[name] = env[name];
  return out;
}

// Starts the refresh in a detached child process that outlives the launcher. Nothing starts unless both
// switches are on, and not within the interval after a failed refresh. Returns whether a child was started.
function startCatalogRefresh(env, stateDir) {
  if (!refreshEnabled(env) || failedRecently(stateDir, Date.now())) return false;
  const child = spawn(process.execPath, [__filename, stateDir], {
    detached: true,
    stdio: 'ignore',
    env: refreshEnvOf(env),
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
  trimModelsDevCatalog,
  readBundledSnapshot,
  loadModelCatalog,
  limitsFor,
  promptWindowOf,
  hasOneMillionMarker,
  cacheFile,
  downloadModelsDev,
  refreshCatalog,
  startCatalogRefresh,
  conflictingKeys,
  refreshEnvOf,
};

// Detached refresh entry point: node model-catalog.cjs <stateDir>. Only startCatalogRefresh runs it.
if (require.main === module) {
  const stateDir = process.argv[2];
  if (!stateDir) process.exit(2);
  refreshCatalog({ stateDir }).then(() => process.exit(0));
}
