/* global process, URL, require, module */
'use strict';
// Provider profile: loads the JSONC profile file, applies OMC_PROVIDER_* overrides,
// validates the result and derives state paths. Nothing here reads a key file or
// touches the network. Errors are ProfileError with a code and exit status 2; messages
// name fields but never print key values or key file paths.

const { existsSync, readFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { isAbsolute, join, resolve } = require('node:path');
const { PROVIDER_CATALOG_ID, catalogEnabled, hasOneMillionMarker, limitsFor, loadModelCatalog, promptWindowOf, providerCatalogEntry, readPins, writePins } = require('./model-catalog.cjs');
const { normalizeMoa } = require('./moa.cjs');

class ProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProfileError';
    this.code = code; // 'config' | 'missing_profile' | 'bad_field'
    this.exit = 2;
  }
}

const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CATALOG_REF = 'catalog:';
const URL_RULE = 'an https URL, or an http URL for a loopback host (127.0.0.1, localhost or [::1])';
// The address that receives a key: https, or plain http only for a loopback host (the key must not travel in clear text to a remote host).
const isKeyEndpoint = (url) => url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.includes(url.hostname));
// Headers and body fields that the gateway sets itself: a profile's extra values may not replace them.
const GATEWAY_HEADERS = Object.freeze(['authorization', 'x-api-key', 'host', 'content-length']);
const GATEWAY_BODY_FIELDS = Object.freeze(['model', 'messages', 'stream']);
// IPv4 of a private network (RFC 1918). Only a profile without a key may send plain http there.
function isPrivateNetworkHost(hostname) {
  const match = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(hostname);
  if (!match) return false;
  const first = Number(match[1]);
  const second = Number(match[2]);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}
const WORKER_TOOLS = Object.freeze(['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob']);
const GUARD_BLOCKED = Object.freeze(['claude', 'claude-code', 'provider-launch', 'provider-worker', 'provider-team', 'provider-task', 'provider-slot-hold', 'provider-accounts-launch', 'provider-local-service']);

// Neutral defaults (see docs/PROVIDER-WORKERS.md, "Profile schema"). Values that belong to one
// installation come from the user's profile, never from these defaults.
const PROFILE_DEFAULTS = Object.freeze({
  shimNames: Object.freeze([]),
  claudeBinary: null,
  stateDir: null,
  models: Object.freeze({ default: 'sonnet' }),
  extraModels: Object.freeze({}),
  vision: Object.freeze({ timeoutMs: 30000 }),
  modelIdPrefixes: Object.freeze([]),
  contextWindow: 200000,
  requestTimeoutMs: 3000000,
  shellTimeoutMs: 660000,
  subagentModel: null,
  roles: Object.freeze(['executor']),
  worker: Object.freeze({
    model: 'sonnet',
    effort: 'high',
    tools: Object.freeze([...WORKER_TOOLS]),
    maxToolCalls: 0,
    mcp: 'none',
    disableJev: true,
    ruleFile: null,
    baseUrl: null,
  }),
  launch: Object.freeze({ disableJevInPrintMode: false }),
  envPassthrough: Object.freeze({ names: Object.freeze([]), prefixes: Object.freeze([]) }),
  limits: Object.freeze({ maxSessions: 4, slotWaitMs: 120000 }),
  quota: Object.freeze({
    adapter: 'none',
    url: null,
    authScheme: 'bearer',
    thresholds: Object.freeze({ pause: 96, stop: 99, weeklyAsWindow: true }),
    exhaustedPercent: 100,
    cacheSeconds: 60,
    pool: Object.freeze({
      dir: null,
      markers: Object.freeze({ pause: 'PAUSE', stop: 'STOP', state: 'QUOTA-STATE' }),
    }),
    stopPattern: null,
  }),
  errorCodes: Object.freeze({ quota: Object.freeze([]), throttle: Object.freeze([]) }),
  proxy: Object.freeze({
    port: null,
    maxConcurrency: 4,
    idleTimeoutSeconds: 0,
    clientToken: 'auto',
    hostCheck: true,
    nonRetryableBodyPatterns: Object.freeze([]),
    retryMaxAttempts: 0,
    retryBaseDelayMs: 1000,
    retryMaxDelayMs: 30000,
    retryAfterCapMs: 120000,
    retryJitterMs: 0,
    maxBufferedBodyBytes: 64 * 1024 * 1024,
    heldBodyCapBytes: 64 * 1024,
    connectTimeoutMs: 30000,
    responseHeaderTimeoutMs: 300000,
    stopGraceMs: 2000,
    logMaxBytes: 8 * 1024 * 1024,
  }),
  // Managed local model service (see lib/local-service.cjs). null: no service; the health URL defaults to baseUrl + /models.
  localService: null,
  guard: Object.freeze({
    blockedCommands: Object.freeze([...GUARD_BLOCKED]),
    allowedCommands: Object.freeze(['provider-advisor']),
    extraProtectedPatterns: Object.freeze([]),
    extraProtectedPaths: Object.freeze([]),
  }),
  advisor: Object.freeze({
    claudeBinary: null,
    commandName: 'provider-advisor',
    defaultModel: 'opus',
    models: Object.freeze(['opus', 'sonnet', 'fable']),
    timeoutSeconds: 600,
    roleFile: null,
    limits: Object.freeze({ perTask: 4, perGroup: 4, topSlots: 2, queueWaitMs: 15000 }),
  }),
  rescue: Object.freeze({ mode: 'off', threshold: 2, advisorLimit: 2 }),
  extraHeaders: Object.freeze({}),
  extraBody: Object.freeze({}),
  sessionAffinityHeader: null,
  accountPool: Object.freeze({
    enabled: false,
    transport: 'gateway',
    ranking: 'balanced',
    quotaRetryAfterSeconds: 60,
    quotaBodyPatterns: Object.freeze([]),
    throttleBenchAfter: 3,
    maxConcurrencyPerAccount: 16,
    sessionTtlDays: 14,
    journalMaxBytes: 8 * 1024 * 1024,
    sharedDir: null,
    fallbackProfile: null,
    fallbackOnOutage: false,
  }),
  batch: Object.freeze({ baseUrl: null, wireApi: null, apiKeyEnv: null }),
  router: Object.freeze({
    enabled: false,
    module: null,
    virtualModels: Object.freeze([]),
    timeoutMs: 2000,
    visionModel: false,
  }),
  offload: Object.freeze({ tasks: Object.freeze({}) }),
  moa: Object.freeze({ presets: Object.freeze({}) }),
});

// Defaults of a localService section; the health URL has no fixed default (see localServiceOf).
const LOCAL_SERVICE_DEFAULTS = Object.freeze({
  args: Object.freeze([]),
  cwd: null,
  env: Object.freeze({}),
  readyTimeoutMs: 120000,
  idleStopMs: 0,
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function fail(path, expected) {
  throw new ProfileError('bad_field', `provider profile field ${path}: expected ${expected}`);
}

// Validators: each takes (value, path) and returns the normalized value or throws.
const rule = {
  str: (v, p) => {
    if (typeof v !== 'string' || !v.trim()) fail(p, 'a non-empty string');
    return v;
  },
  nullableStr: (v, p) => (v === null ? null : rule.str(v, p)),
  url: (v, p) => {
    if (typeof v !== 'string') fail(p, 'a URL string');
    let parsed;
    try { parsed = new URL(v); } catch { fail(p, 'a URL string'); }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') fail(p, URL_RULE);
    return v;
  },
  // An endpoint that receives the key (batch.baseUrl): https, or plain http only for a loopback host.
  keyUrl: (v, p) => {
    rule.url(v, p);
    if (!isKeyEndpoint(new URL(v))) fail(p, URL_RULE);
    return v;
  },
  // An absolute path: a relative command would depend on the working directory of the launcher.
  absPath: (v, p) => {
    if (typeof v !== 'string' || !isAbsolute(v)) fail(p, 'an absolute path');
    return v;
  },
  // A loopback URL (any scheme): the local service and its health check never leave this host.
  loopbackUrl: (v, p) => {
    if (typeof v !== 'string') fail(p, 'a loopback URL string');
    let parsed;
    try { parsed = new URL(v); } catch { fail(p, 'a loopback URL string'); }
    if (!LOOPBACK_HOSTS.includes(parsed.hostname)) fail(p, 'a URL of a loopback host (127.0.0.1, localhost or [::1])');
    return v;
  },
  envMap: (v, p) => {
    if (!isPlain(v) || Object.entries(v).some(([name, value]) => !ENV_NAME.test(name) || typeof value !== 'string')) {
      fail(p, 'an object of environment variable names to string values');
    }
    return { ...v };
  },
  int: (min, max = Number.MAX_SAFE_INTEGER) => (v, p) => {
    if (!Number.isInteger(v) || v < min || v > max) fail(p, `an integer from ${min} to ${max}`);
    return v;
  },
  num: (min, max) => (v, p) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) fail(p, `a number from ${min} to ${max}`);
    return v;
  },
  bool: (v, p) => {
    if (typeof v !== 'boolean') fail(p, 'true or false');
    return v;
  },
  strs: (v, p) => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) fail(p, 'an array of non-empty strings');
    return [...v];
  },
  ints: (v, p) => {
    if (!Array.isArray(v) || v.some((x) => !Number.isInteger(x) || x < 0)) fail(p, 'an array of whole numbers');
    return [...v];
  },
  oneOf: (...allowed) => (v, p) => {
    if (!allowed.includes(v)) fail(p, allowed.join(' | '));
    return v;
  },
  regexes: (v, p) => {
    rule.strs(v, p);
    for (const pattern of v) {
      try { new RegExp(pattern); } catch { fail(p, 'an array of valid regular expressions'); }
    }
    return [...v];
  },
  // A header name the profile may add or use; the gateway's own headers are not allowed.
  headerName: (v, p) => {
    const lower = typeof v === 'string' ? v.toLowerCase() : '';
    if (!/^[a-z0-9!#$%&'*+.^_`|~-]+$/.test(lower)) fail(p, 'a valid header name');
    if (GATEWAY_HEADERS.includes(lower)) fail(p, 'a header the gateway sets itself (authorization, x-api-key, host, content-length) is not allowed here');
    return lower;
  },
  // Extra request headers and body fields of the profile, sent with each provider request (openclaw docs/concepts/model-providers/custom-providers.md).
  extraHeaders: (v, p) => {
    if (!isPlain(v)) fail(p, 'an object of header names to strings');
    const out = {};
    for (const [name, value] of Object.entries(v)) {
      const lower = rule.headerName(name, `${p}.${name}`);
      // Node sends only tab, 0x20-0x7E and 0x80-0xFF in a header value; anything else would throw when the request is made.
      if (typeof value !== 'string' || /[^\t\x20-\x7e\x80-\xff]/.test(value)) fail(`${p}.${name}`, 'a string of printable characters (no line breaks, no characters above U+00FF)');
      out[lower] = value;
    }
    return out;
  },
  extraBody: (v, p) => {
    if (!isPlain(v)) fail(p, 'an object');
    for (const name of Object.keys(v)) {
      if (GATEWAY_BODY_FIELDS.includes(name)) fail(`${p}.${name}`, 'a field the gateway sets itself (model, messages, stream) is not allowed here');
    }
    return { ...v };
  },
  apiKey: (v, p) => {
    const shape = 'an object with exactly one of file, env, command, or none: true';
    if (!isPlain(v)) fail(p, shape);
    const keys = Object.keys(v);
    if (keys.length !== 1 || !['file', 'env', 'command', 'none'].includes(keys[0])) fail(p, shape);
    if (keys[0] === 'none') {
      if (v.none !== true) fail(`${p}.none`, 'true');
      return { none: true };
    }
    return { [keys[0]]: rule.str(v[keys[0]], `${p}.${keys[0]}`) };
  },
  account: (v, p) => {
    if (!isPlain(v)) fail(p, 'an object with the account fields id, label, type, key and optionally priority, maxUsedPercent, roles');
    for (const key of Object.keys(v)) {
      if (!ACCOUNT_FIELDS.includes(key)) fail(`${p}.${key}`, `a known account field (${ACCOUNT_FIELDS.join(', ')})`);
    }
    for (const key of ['id', 'label', 'type', 'key']) {
      if (v[key] === undefined) fail(`${p}.${key}`, 'a required account field');
    }
    if (typeof v.id !== 'string' || !ACCOUNT_ID.test(v.id)) fail(`${p}.id`, 'an id of 1 to 64 letters, digits, _ or -');
    const entry = {
      id: v.id,
      label: rule.str(v.label, `${p}.label`),
      type: rule.oneOf(...ACCOUNT_TYPES)(v.type, `${p}.type`),
      key: rule.apiKey(v.key, `${p}.key`),
    };
    if (v.priority !== undefined) entry.priority = rule.int(0)(v.priority, `${p}.priority`);
    if (v.maxUsedPercent !== undefined) entry.maxUsedPercent = rule.num(0, 100)(v.maxUsedPercent, `${p}.maxUsedPercent`);
    if (v.roles !== undefined) entry.roles = rule.strs(v.roles, `${p}.roles`);
    return entry;
  },
  accounts: (v, p) => {
    if (!Array.isArray(v) || v.length === 0) fail(p, 'a non-empty array of accounts');
    const seen = new Set();
    return v.map((entry, i) => {
      const here = `${p}.${i}`;
      const checked = rule.account(entry, here);
      if (seen.has(checked.id)) fail(`${here}.id`, 'an id not used by another account');
      seen.add(checked.id);
      return checked;
    });
  },
  // Extra models, keyed by a local name that is not a tier name: the model id the provider knows, its wire format, and whether
  // the model reads images (vision) and may take a whole image turn as its agent (agent). Used by lib/vision.cjs.
  extraModels: (v, p) => {
    if (!isPlain(v)) fail(p, 'an object of extra models keyed by name');
    const out = {};
    for (const [name, entry] of Object.entries(v)) {
      const here = `${p}.${name}`;
      if (!EXTRA_NAME.test(name) || TIERS.includes(name)) fail(here, 'a name of 1 to 32 letters, digits, _ or - that is not a tier name');
      if (!isPlain(entry)) fail(here, `an object with the fields ${EXTRA_FIELDS.join(', ')}`);
      for (const key of Object.keys(entry)) {
        if (!EXTRA_FIELDS.includes(key)) fail(`${here}.${key}`, `a known extra model field (${EXTRA_FIELDS.join(', ')})`);
      }
      if (typeof entry.id !== 'string' || entry.id === '') fail(`${here}.id`, 'a non-empty model id');
      const checked = { id: entry.id, wireApi: 'anthropic', vision: false, agent: false };
      if (entry.wireApi !== undefined) checked.wireApi = rule.oneOf('anthropic', 'chat-completions', 'responses')(entry.wireApi, `${here}.wireApi`);
      if (entry.vision !== undefined) checked.vision = rule.bool(entry.vision, `${here}.vision`);
      if (entry.agent !== undefined) checked.agent = rule.bool(entry.agent, `${here}.agent`);
      if (checked.agent && !checked.vision) fail(`${here}.agent`, 'true only together with vision true');
      out[name] = checked;
    }
    return out;
  },
};

const ACCOUNT_FIELDS = ['id', 'label', 'type', 'key', 'priority', 'maxUsedPercent', 'roles'];
const ACCOUNT_TYPES = ['api-key', 'oauth-token'];
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EXTRA_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const EXTRA_FIELDS = ['id', 'wireApi', 'vision', 'agent'];

// Named tasks of the offload worker (provider-offload.cjs): the kind, the tier, and the limits of the file and of the answer.
const OFFLOAD_KINDS = ['summarize', 'digest', 'generate'];
const OFFLOAD_FIELDS = ['kind', 'model', 'temperature', 'instructions', 'maxFileBytes', 'maxResultChars'];
const offloadTask = (v, p) => {
  if (!isPlain(v)) fail(p, 'an object with kind and model');
  const unknown = Object.keys(v).find((k) => !OFFLOAD_FIELDS.includes(k));
  if (unknown !== undefined) fail(`${p}.${unknown}`, `one of ${OFFLOAD_FIELDS.join(', ')}`);
  return {
    kind: rule.oneOf(...OFFLOAD_KINDS)(v.kind, `${p}.kind`),
    model: rule.oneOf('opus', 'sonnet', 'haiku')(v.model, `${p}.model`),
    temperature: v.temperature === undefined ? null : rule.num(0, 2)(v.temperature, `${p}.temperature`),
    instructions: v.instructions === undefined ? '' : (typeof v.instructions === 'string' ? v.instructions : fail(`${p}.instructions`, 'a string')),
    maxFileBytes: v.maxFileBytes === undefined ? 65536 : rule.int(64, 1048576)(v.maxFileBytes, `${p}.maxFileBytes`),
    maxResultChars: v.maxResultChars === undefined ? 4000 : rule.int(1, 16384)(v.maxResultChars, `${p}.maxResultChars`),
  };
};
const offloadTasks = (v, p) => {
  if (!isPlain(v)) fail(p, 'an object of named tasks');
  const out = {};
  for (const [name, task] of Object.entries(v)) out[name] = offloadTask(task, `${p}.${name}`);
  return out;
};

const TIER = {
  id: rule.str,
  name: rule.str,
  description: rule.str,
  contextWindow: rule.int(1),
  wireApi: rule.oneOf('anthropic', 'chat-completions', 'responses', 'kiro'),
  toolShim: rule.bool,
  vision: rule.bool,
};
const TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);

// Schema tree: a function validates a leaf; a nested object describes an object section.
const SCHEMA = {
  baseUrl: rule.url,
  apiKey: rule.apiKey,
  accounts: rule.accounts,
  extraHeaders: rule.extraHeaders,
  extraBody: rule.extraBody,
  sessionAffinityHeader: (v, p) => (v === null ? null : rule.headerName(v, p)),
  shimNames: rule.strs,
  claudeBinary: rule.nullableStr,
  stateDir: rule.nullableStr,
  models: {
    opus: TIER,
    sonnet: TIER,
    haiku: TIER,
    default: rule.oneOf('opus', 'sonnet', 'haiku'),
  },
  extraModels: rule.extraModels,
  vision: {
    timeoutMs: rule.int(1, 2 ** 31),
  },
  modelIdPrefixes: rule.strs,
  contextWindow: rule.int(1),
  requestTimeoutMs: rule.int(1),
  shellTimeoutMs: rule.int(1),
  subagentModel: (v, p) => (v === null ? null : rule.str(v, p)),
  roles: rule.strs,
  worker: {
    model: rule.str,
    effort: rule.oneOf('low', 'medium', 'high', 'xhigh', 'max'),
    tools: rule.strs,
    maxToolCalls: rule.int(0),
    mcp: rule.oneOf('none', 'inherit'),
    disableJev: rule.bool,
    ruleFile: rule.nullableStr,
    baseUrl: (v, p) => (v === null ? null : rule.keyUrl(v, p)),
  },
  launch: {
    disableJevInPrintMode: rule.bool,
  },
  envPassthrough: {
    names: rule.strs,
    prefixes: rule.strs,
  },
  limits: {
    maxSessions: rule.int(1),
    slotWaitMs: rule.int(0),
  },
  quota: {
    adapter: rule.oneOf('monitor-limits', 'clawrouter-usage', 'none'),
    url: rule.nullableStr,
    authScheme: rule.oneOf('bearer', 'raw'),
    thresholds: {
      pause: rule.num(0, 100),
      stop: rule.num(0, 100),
      weeklyAsWindow: rule.bool,
    },
    exhaustedPercent: rule.int(1, 100),
    cacheSeconds: rule.int(0),
    pool: {
      dir: rule.nullableStr,
      markers: {
        pause: rule.str,
        stop: rule.str,
        state: rule.str,
      },
    },
    stopPattern: (v, p) => (v === null ? null : rule.regexes([v], p)[0]),
  },
  errorCodes: {
    quota: rule.ints,
    throttle: rule.ints,
  },
  proxy: {
    port: (v, p) => (v === null ? null : rule.int(1, 65535)(v, p)),
    maxConcurrency: rule.int(1),
    idleTimeoutSeconds: rule.int(0),
    clientToken: (v, p) => {
      if (v === 'auto' || v === 'none') return v;
      return rule.str(v, p);
    },
    hostCheck: rule.bool,
    nonRetryableBodyPatterns: rule.regexes,
    retryMaxAttempts: rule.int(0, 2 ** 31),
    retryBaseDelayMs: rule.int(1, 2 ** 31),
    retryMaxDelayMs: rule.int(1, 2 ** 31),
    retryAfterCapMs: rule.int(0, 2 ** 31),
    retryJitterMs: rule.int(0, 2 ** 31),
    maxBufferedBodyBytes: rule.int(1, 2 ** 40),
    heldBodyCapBytes: rule.int(1, 2 ** 31),
    connectTimeoutMs: rule.int(1, 2 ** 31),
    responseHeaderTimeoutMs: rule.int(1, 2 ** 31),
    stopGraceMs: rule.int(0, 2 ** 31),
    logMaxBytes: rule.int(1, 2 ** 40),
  },
  guard: {
    blockedCommands: rule.strs,
    allowedCommands: rule.strs,
    extraProtectedPatterns: rule.strs,
    extraProtectedPaths: rule.strs,
  },
  advisor: {
    claudeBinary: rule.nullableStr,
    commandName: rule.str,
    defaultModel: rule.str,
    models: rule.strs,
    timeoutSeconds: rule.int(1),
    roleFile: rule.nullableStr,
    limits: {
      perTask: rule.int(0),
      perGroup: rule.int(0),
      topSlots: rule.int(0),
      queueWaitMs: rule.int(0),
    },
  },
  rescue: {
    mode: rule.oneOf('off', 'shadow', 'active'),
    threshold: rule.int(0),
    advisorLimit: rule.int(0),
  },
  localService: {
    command: rule.absPath,
    args: rule.strs,
    cwd: rule.nullableStr,
    env: rule.envMap,
    healthUrl: rule.loopbackUrl,
    readyTimeoutMs: rule.int(1),
    idleStopMs: rule.int(0),
  },
  accountPool: {
    enabled: rule.bool,
    transport: rule.oneOf('gateway', 'process'),
    ranking: rule.oneOf('balanced', 'earliest-reset'),
    quotaRetryAfterSeconds: rule.int(0),
    quotaBodyPatterns: rule.regexes,
    throttleBenchAfter: rule.int(1),
    maxConcurrencyPerAccount: rule.int(1),
    sessionTtlDays: rule.int(1),
    journalMaxBytes: rule.int(1, 2 ** 40),
    sharedDir: rule.nullableStr,
    fallbackProfile: rule.nullableStr,
    fallbackOnOutage: rule.bool,
  },
  // Batch engine (provider-batch): the endpoint (it receives the key: https, or loopback http), the wire name (absent: the default wire) and the name of the environment variable that holds its key.
  batch: {
    baseUrl: (v, p) => (v === null ? null : rule.keyUrl(v, p)),
    wireApi: rule.nullableStr,
    apiKeyEnv: rule.nullableStr,
  },
  router: {
    enabled: rule.bool,
    module: rule.nullableStr,
    virtualModels: rule.strs,
    timeoutMs: rule.int(1, 2 ** 31),
    visionModel: rule.bool,
  },
  offload: {
    tasks: offloadTasks,
  },
  moa: (v, p) => normalizeMoa(v, p, fail),
};

function applyShape(shape, input, base, path, warnings) {
  for (const key of Object.keys(input)) {
    const here = path ? `${path}.${key}` : key;
    const entry = shape[key];
    if (entry === undefined) {
      warnings.push(here);
      continue;
    }
    if (typeof entry === 'function') {
      base[key] = entry(input[key], here);
      continue;
    }
    if (!isPlain(input[key])) fail(here, 'an object');
    base[key] = applyShape(entry, input[key], isPlain(base[key]) ? { ...base[key] } : {}, here, warnings);
  }
  return base;
}

// Mirrors src/utils/jsonc.ts:stripJsoncComments (comment removal; string literals are copied verbatim).
function stripJsoncComments(content) {
  let result = '';
  let i = 0;
  if (content.charCodeAt(0) === 0xfeff) i = 1;
  while (i < content.length) {
    if (content[i] === '/' && content[i + 1] === '/') {
      while (i < content.length && content[i] !== '\n') i++;
      continue;
    }
    if (content[i] === '/' && content[i + 1] === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i++;
      if (i >= content.length) throw new SyntaxError('Unterminated JSONC block comment');
      i += 2;
      result += ' ';
      continue;
    }
    if (content[i] === '"') {
      result += content[i++];
      while (i < content.length && content[i] !== '"') {
        if (content[i] === '\\') {
          result += content[i++];
          if (i < content.length) result += content[i++];
          continue;
        }
        result += content[i++];
      }
      if (i < content.length) result += content[i++];
      continue;
    }
    result += content[i++];
  }
  return result;
}

function expandHome(p) {
  if (typeof p !== 'string') return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

function profilesFilePath(env = process.env) {
  const explicit = nonEmpty(env.OMC_PROVIDER_PROFILES_FILE);
  if (explicit) return resolve(expandHome(explicit));
  const configHome = nonEmpty(env.XDG_CONFIG_HOME) ?? join(nonEmpty(env.HOME) ?? homedir(), '.config');
  return join(configHome, 'claude-omc', 'providers.jsonc');
}

function readDocument(file) {
  if (!existsSync(file)) return null;
  let doc;
  try {
    doc = JSON.parse(stripJsoncComments(readFileSync(file, 'utf8')));
  } catch {
    throw new ProfileError('config', 'provider profiles file is not valid JSONC');
  }
  if (!isPlain(doc) || !isPlain(doc.profiles)) {
    throw new ProfileError('config', 'provider profiles file needs an object with a "profiles" object');
  }
  return doc;
}

function setPath(target, dotted, value) {
  const parts = dotted.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    if (!isPlain(node[part])) node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
}

const intFrom = (min, max) => (v, p) => {
  if (!/^\d+$/.test(v)) fail(p, 'a whole number');
  return rule.int(min, max)(Number(v), p);
};

// OMC_PROVIDER_* overrides: an environment value that is set, non-empty and valid wins over the file.
const ENV_OVERRIDES = [
  ['OMC_PROVIDER_ROLES', 'roles', (v, p) => rule.strs(v.split(',').map((s) => s.trim()).filter(Boolean), p)],
  ['OMC_PROVIDER_WORKER_MODEL', 'worker.model', rule.str],
  ['OMC_PROVIDER_WORKER_EFFORT', 'worker.effort', SCHEMA.worker.effort],
  ['OMC_PROVIDER_MAX_TOOL_CALLS', 'worker.maxToolCalls', intFrom(0)],
  ['OMC_PROVIDER_MAX_SESSIONS', 'limits.maxSessions', intFrom(1)],
  ['OMC_PROVIDER_SLOT_WAIT_MS', 'limits.slotWaitMs', intFrom(0)],
  ['OMC_PROVIDER_STATE_DIR', 'stateDir', rule.str],
  ['OMC_PROVIDER_POOL_DIR', 'quota.pool.dir', rule.str],
  ['OMC_PROVIDER_STOP_PATTERN', 'quota.stopPattern', (v, p) => rule.regexes([v], p)[0]],
  // Batch engine (provider-batch): the wire, the endpoint and the name of the key variable, for one run without editing the profile.
  ['OMC_BATCH_PROVIDER', 'batch.wireApi', rule.str],
  ['OMC_BATCH_BASE_URL', 'batch.baseUrl', rule.keyUrl],
  ['OMC_BATCH_API_KEY_ENV', 'batch.apiKeyEnv', rule.str],
];

function requireFields(profile, name) {
  const need = (ok, what) => {
    if (!ok) throw new ProfileError('bad_field', `provider profile "${name}" lacks ${what}`);
  };
  need(typeof profile.baseUrl === 'string', 'required field baseUrl');
  need(Array.isArray(profile.accounts) && profile.accounts.length > 0, 'required field accounts (one or more accounts, or the single key source apiKey)');
  need(isPlain(profile.models) && isPlain(profile.models.opus) && typeof profile.models.opus.id === 'string', 'required field models.opus.id');
  need(isPlain(profile.models) && isPlain(profile.models.sonnet) && typeof profile.models.sonnet.id === 'string', 'required field models.sonnet.id');
  for (const tier of ['opus', 'sonnet', 'haiku']) {
    if (profile.models[tier] !== undefined) need(typeof profile.models[tier].id === 'string' && profile.models[tier].id.trim() !== '', `models.${tier}.id`);
  }
  // A profile translates all of its tiers or none: a mix would send one tier to the translated route and another to <baseUrl>/v1/messages.
  const wireOf = (tier) => (profile.models[tier] ?? profile.models.sonnet).wireApi ?? 'anthropic';
  for (const tier of TIERS) {
    const translatedTier = wireOf(tier) !== 'anthropic';
    if (translatedTier !== (wireOf('opus') !== 'anthropic')) {
      throw new ProfileError('bad_field', `provider profile "${name}" mixes wireApi values: models.${tier}.wireApi is "${wireOf(tier)}" but models.opus.wireApi is "${wireOf('opus')}"; set one value on every tier, or none`);
    }
  }
}

// The router needs an absolute module path and at least one virtual model id, and a virtual id is not a model id of the profile.
function checkRouter(profile, name) {
  const router = profile.router;
  if (!router.enabled) return;
  const field = `profiles.${name}.router`;
  if (router.module === null || !isAbsolute(router.module)) throw new ProfileError('bad_field', `provider profile field ${field}.module: expected an absolute path when router is enabled`);
  if (router.virtualModels.length === 0) throw new ProfileError('bad_field', `provider profile field ${field}.virtualModels: expected at least one id when router is enabled`);
  // A tier without its own model (haiku is optional) takes the sonnet model, as the router does.
  const ids = ['opus', 'sonnet', 'haiku'].map((tier) => (profile.models[tier] ?? profile.models.sonnet).id);
  if (router.virtualModels.some((id) => ids.includes(id))) throw new ProfileError('bad_field', `provider profile field ${field}.virtualModels: expected ids that are not model ids of the profile`);
}

// The tool shim writes the calls into the answer text, so its model must be translated (a wireApi other than anthropic).
function checkToolShim(profile, name) {
  for (const tier of ['opus', 'sonnet', 'haiku']) {
    const entry = profile.models[tier];
    if (!isPlain(entry) || entry.toolShim !== true) continue;
    if ((entry.wireApi ?? 'anthropic') === 'anthropic') {
      throw new ProfileError('bad_field', `provider profile field profiles.${name}.models.${tier}.toolShim: expected a wireApi other than anthropic`);
    }
    // Kiro has native tool calling and its own translator, which does not run the shim.
    if (entry.wireApi === 'kiro') {
      throw new ProfileError('bad_field', `provider profile field profiles.${name}.models.${tier}.toolShim: the kiro wire format does not take the tool shim`);
    }
  }
}

// The fallback profile serves the requests that the pool of this profile cannot serve. It needs the pool switched on, must be
// another defined profile, and must have no fallback of its own (no chains). The chain is off while the field is null.
// fallbackOnOutage (the fallback also takes the requests of a provider outage, see createOutageBreaker) needs the fallback profile.
function checkFallback(profile, name, profiles) {
  const fallback = profile.accountPool.fallbackProfile;
  if (fallback === null) {
    if (profile.accountPool.fallbackOnOutage === true) throw new ProfileError('bad_field', `provider profile field profiles.${name}.accountPool.fallbackOnOutage: needs accountPool.fallbackProfile`);
    return;
  }
  const field = `profiles.${name}.accountPool.fallbackProfile`;
  if (!profile.accountPool.enabled) throw new ProfileError('bad_field', `provider profile field ${field}: needs accountPool.enabled true`);
  if (fallback === name || !Object.keys(profiles).includes(fallback)) {
    throw new ProfileError('bad_field', `provider profile field ${field}: expected the name of another defined profile`);
  }
  const target = profiles[fallback];
  if (!isPlain(target) || !isPlain(target.accountPool) || target.accountPool.enabled !== true) {
    throw new ProfileError('bad_field', `provider profile field ${field}: the fallback profile needs accountPool.enabled true`);
  }
  // The fallback pool needs a key for each account: a keyless account (apiKey none) cannot take the fallback route.
  const keyless = target.apiKey?.none === true || (Array.isArray(target.accounts) && target.accounts.some((entry) => entry?.key?.none === true));
  if (keyless) {
    throw new ProfileError('bad_field', `provider profile field ${field}: the fallback profile may not use apiKey none (its account pool needs a key)`);
  }
  const other = isPlain(target) && isPlain(target.accountPool) ? target.accountPool.fallbackProfile : undefined;
  if (other !== undefined && other !== null) {
    throw new ProfileError('bad_field', `provider profile field ${field}: the fallback profile must not have a fallback of its own`);
  }
}

// A profile's state directory, read from the profiles file without validating the profile. The provider catalog command uses it
// to reach the catalog even when the profile itself does not load (for example when a catalog host changed and must be accepted).
function profileStateDir(env = process.env, { name, file } = {}) {
  const doc = readDocument(file ?? profilesFilePath(env));
  if (!doc) throw new ProfileError('missing_profile', 'no provider profiles file; create providers.jsonc or set OMC_PROVIDER_PROFILES_FILE');
  const chosen = chooseProfileName(doc, env, name);
  const own = isPlain(doc.profiles[chosen]) ? doc.profiles[chosen].stateDir : undefined;
  return stateDirOf({ stateDir: own, name: chosen }, env);
}

function chooseProfileName(doc, env, name) {
  const names = Object.keys(doc.profiles);
  const chosen = nonEmpty(name) ?? nonEmpty(env.OMC_PROVIDER_PROFILE) ?? nonEmpty(doc.defaultProfile) ?? (names.length === 1 ? names[0] : null);
  if (!chosen) throw new ProfileError('missing_profile', 'no provider profile selected; set OMC_PROVIDER_PROFILE or defaultProfile');
  if (!names.includes(chosen)) throw new ProfileError('missing_profile', `provider profile "${chosen}" is not defined`);
  return chosen;
}

// `extends: "catalog:<id>"`: the catalog provider fills the fields the profile leaves out (baseUrl, and for each tier its wire format,
// name and window from the tier's model id); the profile's own fields win. A baseUrl taken from the catalog is
// pinned to its host (returned as `pin`), so a changed host cannot receive the key unnoticed.
function applyCatalogExtends(input, chosen, env) {
  if (input.extends === undefined) return { input, pin: null };
  const ref = typeof input.extends === 'string' ? input.extends : '';
  const id = ref.startsWith(CATALOG_REF) ? ref.slice(CATALOG_REF.length) : '';
  if (!PROVIDER_CATALOG_ID.test(id)) fail(`profiles.${chosen}.extends`, `"${CATALOG_REF}<id>"`);
  const stateDir = stateDirOf({ stateDir: input.stateDir, name: chosen }, env);
  const entry = providerCatalogEntry(stateDir, id);
  if (!entry) throw new ProfileError('bad_field', `provider profile "${chosen}" extends ${ref}, which the provider catalog does not have; run provider-catalog.cjs update`);
  const own = { ...input };
  delete own.extends;
  const merged = { ...own, baseUrl: own.baseUrl === undefined ? entry.baseUrl : own.baseUrl };
  if (isPlain(own.models)) {
    merged.models = { ...own.models };
    for (const tier of TIERS) {
      const tierInput = own.models[tier];
      if (!isPlain(tierInput) || typeof tierInput.id !== 'string') continue;
      const model = entry.models.find((candidate) => candidate.id === tierInput.id);
      merged.models[tier] = { ...catalogTier(entry, model), ...tierInput };
    }
  }
  const pin = own.baseUrl === undefined ? { id, host: new URL(entry.baseUrl).host, stateDir } : null;
  return { input: merged, pin };
}

// The tier fields that a catalog provider and model supply.
function catalogTier(entry, model) {
  const fields = { wireApi: entry.wireApi };
  if (model) {
    if (model.name !== undefined) fields.name = model.name;
    if (model.contextWindow !== undefined) fields.contextWindow = model.contextWindow;
  }
  return fields;
}

// The first use of a catalog host pins it; a later different host stops the start until `accept` pins the new one.
// The pins are read again just before a first-use write, so a pin another process wrote meanwhile is kept; a failed write is
// a warning, because the check itself passed.
function enforcePin(pin, chosen, warn) {
  let pins = readPins(pin.stateDir);
  if (pins[pin.id] === undefined) {
    pins = readPins(pin.stateDir);
    if (pins[pin.id] === undefined) {
      try {
        writePins(pin.stateDir, { ...pins, [pin.id]: pin.host });
      } catch (error) {
        warn(`provider profile "${chosen}": the catalog host of "${pin.id}" was not pinned: ${error.message}`);
      }
      return;
    }
  }
  if (pins[pin.id] !== pin.host) {
    throw new ProfileError('bad_field', `provider profile "${chosen}" field baseUrl: the catalog host of "${pin.id}" is not the pinned one; check the catalog, then run provider-catalog.cjs accept ${pin.id}`);
  }
}

function loadProfile(env = process.env, { name, file, onWarning } = {}) {
  const warn = onWarning ?? ((text) => process.stderr.write(`${text}\n`));
  const path = file ?? profilesFilePath(env);
  const doc = readDocument(path);
  if (!doc) {
    // `unconfigured`: nothing is set up at all (the one case where a caller may fall back to plain Claude). The two errors below mean that a
    // profiles file exists and no usable profile was selected.
    throw Object.assign(new ProfileError('missing_profile', 'no provider profiles file; create providers.jsonc or set OMC_PROVIDER_PROFILES_FILE'), { unconfigured: true });
  }
  const chosen = chooseProfileName(doc, env, name);
  if (!isPlain(doc.profiles[chosen])) throw new ProfileError('bad_field', `provider profile "${chosen}" must be an object`);

  const { input, pin } = applyCatalogExtends(doc.profiles[chosen], chosen, env);
  if (input.apiKey !== undefined && input.accounts !== undefined) {
    throw new ProfileError('bad_field', `provider profile "${chosen}" sets both accounts and apiKey; keep the accounts list only`);
  }
  const warnings = [];
  const base = JSON.parse(JSON.stringify(PROFILE_DEFAULTS));
  const profile = applyShape(SCHEMA, input, base, `profiles.${chosen}`, warnings);
  // The defaults are copied before the file is applied, so only the file says whether contextWindow was set.
  profile.contextWindowExplicit = input.contextWindow !== undefined;
  for (const preset of Object.values(profile.moa.presets)) {
    for (const slot of preset.reference_models) {
      if (slot.profile && !Object.hasOwn(doc.profiles, slot.profile)) {
        throw new ProfileError('bad_field', `provider profile "${chosen}" moa reference names profile "${slot.profile}", which is not defined`);
      }
    }
  }
  // The old single key source becomes a pool of 1 account; from here on the code reads only `accounts`.
  if (profile.apiKey !== undefined) {
    profile.accounts = [singleAccount(profile.apiKey)];
    delete profile.apiKey;
  }
  for (const field of warnings) warn(`provider profile: unknown field ${field} ignored`);

  for (const [variable, dotted, check] of ENV_OVERRIDES) {
    const raw = nonEmpty(env[variable]);
    if (raw) setPath(profile, dotted, check(raw, variable));
  }
  // The Kiro wire is a switch of its own: a profile with a kiro model needs OMC_KIRO=1 (docs/PROVIDER-WORKERS.md, "Kiro").
  if (env.OMC_KIRO !== '1' && Object.values(profile.models).some((entry) => entry && entry.wireApi === 'kiro')) {
    throw new ProfileError('bad_field', `provider profile "${chosen}" uses wireApi kiro: set OMC_KIRO=1 to allow it`);
  }
  const keyFile = nonEmpty(env.OMC_PROVIDER_API_KEY_FILE);
  const testUrl = testBaseUrl(env);
  if (keyFile) profile.accounts = [singleAccount({ file: keyFile })];
  if (testUrl) profile.baseUrl = testUrl;
  if (nonEmpty(env.OMC_PROVIDER_ROUTER) === '1') profile.router.enabled = true;
  if (nonEmpty(env.OMC_PROVIDER_VISION) === '1') profile.router.visionModel = true;

  requireFields(profile, chosen);
  profile.localService = profile.localService ? localServiceOf(profile.localService, profile.baseUrl, chosen) : null;
  checkFallback(profile, chosen, doc.profiles);
  checkEndpoint(profile, chosen);
  checkKeylessPool(profile, chosen);
  // The process transport hands the account token to the child as CLAUDE_CODE_OAUTH_TOKEN: only a subscription (oauth-token) account has one.
  // Checked after the key-file override, so it covers the account the child would get.
  if (profile.accountPool.transport === 'process') {
    const other = accountsOf(profile).find((entry) => entry.type !== 'oauth-token');
    if (other) throw new ProfileError('bad_field', `provider profile field profiles.${chosen}.accountPool.transport: the process transport takes only oauth-token accounts; account ${other.id} is ${other.type}`);
  }
  if (pin) enforcePin(pin, chosen, warn);
  checkRouter(profile, chosen);
  checkToolShim(profile, chosen);
  // The tool shim is opt-in twice: models.<tier>.toolShim and OMC_PROVIDER_TOOL_SHIM=1. Without the switch every tier is off.
  if (nonEmpty(env.OMC_PROVIDER_TOOL_SHIM) !== '1') {
    for (const tier of ['opus', 'sonnet', 'haiku']) {
      if (isPlain(profile.models[tier]) && profile.models[tier].toolShim === true) profile.models[tier].toolShim = false;
    }
  }
  profile.name = chosen;
  profile.file = path;
  profile.stateDir = profile.stateDir ? resolve(expandHome(profile.stateDir)) : null;
  profile.claudeBinary = expandHome(profile.claudeBinary);
  profile.quota.pool.dir = profile.quota.pool.dir ? resolve(expandHome(profile.quota.pool.dir)) : null;
  profile.worker.ruleFile = expandHome(profile.worker.ruleFile);
  profile.accounts = profile.accounts.map((entry) => (entry.key.file ? { ...entry, key: { file: resolve(expandHome(entry.key.file)) } } : entry));
  if (catalogEnabled(env)) {
    profile.windows = resolveWindows(profile, loadModelCatalog(stateDirOf(profile, env)));
    profile.contextWindow = profile.windows[profile.models.default].contextWindow;
  }
  return { name: chosen, file: path, profile, fromFile: true };
}


// The pool of 1 account that a single key source stands for (the old apiKey, or the test-only key file).
function singleAccount(key) {
  return { id: 'default', label: 'default', type: 'api-key', key };
}

// The localService section with its defaults. The health URL defaults to the base URL with /models; either one must be a loopback URL.
function localServiceOf(input, baseUrl, name) {
  if (input.command === undefined) throw new ProfileError('bad_field', `provider profile "${name}" lacks required field localService.command`);
  const service = { ...LOCAL_SERVICE_DEFAULTS, ...input };
  service.healthUrl = rule.loopbackUrl(service.healthUrl ?? `${baseUrl.replace(/\/+$/, '')}/models`, 'localService.healthUrl');
  service.cwd = service.cwd ? resolve(expandHome(service.cwd)) : null;
  return service;
}

// The accounts of a loaded profile. Callers read the pool through here.
function accountsOf(profile) {
  return profile.accounts;
}

// Context window of each tier, used only with the catalog switch on. A tier's own value, then the profile's contextWindow when the file sets it,
// then a one-million id marker ("[1m]"), then the catalog's prompt window of the tier's model id, then the profile default. A tier without its own
// entry (haiku) follows the sonnet entry. `fallback` is true when the window is only the profile default.
const ONE_MILLION_WINDOW = 1000000;
function resolveWindows(profile, catalogDoc) {
  const windows = {};
  for (const tier of TIERS) {
    const entry = profile.models[tier] ?? profile.models.sonnet;
    const known = promptWindowOf(limitsFor(catalogDoc, entry.id));
    const explicit = entry.contextWindow
      ?? (profile.contextWindowExplicit ? profile.contextWindow : undefined)
      ?? (hasOneMillionMarker(entry.id) ? ONE_MILLION_WINDOW : undefined);
    windows[tier] = { contextWindow: explicit ?? known ?? profile.contextWindow, fallback: explicit === undefined && known === undefined };
  }
  return windows;
}

// True when no account of the profile carries a key (apiKey none): the gateway then sends no credential.
function isKeyless(profile) {
  return accountsOf(profile).every((entry) => entry.key.none === true);
}

// Where the key goes: an https address, or a loopback address over http. A keyless profile (apiKey none) may also use a private network
// address over http, because no secret travels there. The rule follows claw-code docs/local-openai-compatible-providers.md (MIT).
// worker.baseUrl, the address of the provider workers, follows the same rule as baseUrl.
function checkEndpoint(profile, chosen) {
  const keyless = isKeyless(profile);
  for (const [field, value] of [['baseUrl', profile.baseUrl], ['worker.baseUrl', profile.worker.baseUrl]]) {
    if (value === null) continue;
    const url = new URL(value);
    if (!keyless) {
      if (!isKeyEndpoint(url)) fail(`profiles.${chosen}.${field}`, URL_RULE);
    } else if (!LOOPBACK_HOSTS.includes(url.hostname) && !isPrivateNetworkHost(url.hostname)) {
      fail(`profiles.${chosen}.apiKey`, `none only with a ${field} on a loopback or private network host (127.0.0.1, localhost, [::1], 10/8, 172.16/12, 192.168/16)`);
    }
  }
}

// The account pool rotates keys: with accountPool.enabled every account needs a key source, so apiKey none is refused there.
function checkKeylessPool(profile, chosen) {
  if (profile.accountPool.enabled && accountsOf(profile).some((entry) => entry.key.none === true)) {
    fail(`profiles.${chosen}.accounts`, 'a key source for every account while accountPool.enabled is true (apiKey none is not allowed with the pool)');
  }
}

// True when the account pool is on and the profile has a subscription account (type oauth-token): without the gateway that account's token would be
// copied into a settings file, so the start is refused. With the pool off the profile starts as before (no refusal).
function subscriptionNeedsGateway(profile) {
  return profile.accountPool.enabled === true && accountsOf(profile).some((entry) => entry.type === 'oauth-token');
}

// True when a model of the profile is translated (wireApi other than anthropic): its requests reach the provider only through the
// account gateway, so a start without a running gateway is refused by the caller.
function translatesModels(profile) {
  return TIERS.some((tier) => isPlain(profile.models[tier]) && profile.models[tier].wireApi !== undefined && profile.models[tier].wireApi !== 'anthropic');
}

// Test-only pair: a loopback base URL (OMC_PROVIDER_BASE_URL) is accepted only together with
// OMC_PROVIDER_API_KEY_FILE, so a forgotten test variable cannot send a real key to a foreign address.
function testBaseUrl(env = process.env) {
  const base = nonEmpty(env.OMC_PROVIDER_BASE_URL);
  const keyFile = nonEmpty(env.OMC_PROVIDER_API_KEY_FILE);
  if (!base && !keyFile) return null;
  if (!base || !keyFile) {
    throw new ProfileError('config', 'OMC_PROVIDER_BASE_URL and OMC_PROVIDER_API_KEY_FILE must be set together');
  }
  let host;
  try {
    host = new URL(base).hostname;
  } catch {
    throw new ProfileError('config', 'OMC_PROVIDER_BASE_URL is not a URL');
  }
  if (!LOOPBACK_HOSTS.includes(host)) {
    throw new ProfileError('config', 'OMC_PROVIDER_BASE_URL is allowed only for a loopback host');
  }
  return base;
}

function stateDirOf(profile, env = process.env) {
  const fromEnv = nonEmpty(env.OMC_PROVIDER_STATE_DIR);
  if (fromEnv) return resolve(expandHome(fromEnv));
  if (profile.stateDir) return resolve(expandHome(profile.stateDir));
  return join(homedir(), '.omc', 'state', 'provider', profile.name || 'default');
}

function statePath(profile, env, ...parts) {
  return join(stateDirOf(profile, env), ...parts);
}

// Advisor model for a provider session: OMC_PROVIDER_ADVISOR_MODEL (trimmed, lower case),
// the default when empty, null when the value is not in advisor.models.
function advisorModel(profile, env = process.env) {
  const advisor = { ...PROFILE_DEFAULTS.advisor, ...(profile.advisor || {}) };
  const raw = String(env.OMC_PROVIDER_ADVISOR_MODEL ?? '').trim().toLowerCase();
  if (!raw) return advisor.defaultModel;
  return advisor.models.includes(raw) ? raw : null;
}

module.exports = {
  ProfileError,
  PROFILE_DEFAULTS,
  LOOPBACK_HOSTS,
  WORKER_TOOLS,
  GUARD_BLOCKED,
  loadProfile,
  profileStateDir,
  readDocument,
  accountsOf,
  isKeyless,
  isPrivateNetworkHost,
  subscriptionNeedsGateway,
  translatesModels,
  profilesFilePath,
  stateDirOf,
  statePath,
  testBaseUrl,
  advisorModel,
  stripJsoncComments,
  expandHome,
};
