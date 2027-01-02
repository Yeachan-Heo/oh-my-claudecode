#!/usr/bin/env node
/* global process, Buffer, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval */
// Local loopback proxy for an Anthropic-compatible provider, and the command that controls it.
//
//   provider-proxy.mjs start  [options]   start the shared background server (idempotent)
//   provider-proxy.mjs stop   [options]   stop it (idempotent)
//   provider-proxy.mjs status [--json] [options]
//
// One server runs per state directory. It listens on 127.0.0.1 only, limits the number of
// requests in flight to the provider (one global FIFO gate), replaces the client credentials
// with the provider key that only the server holds, retries throttling (429) and 5xx answers
// before the client sees them, and streams every other answer without buffering. With the account
// pool enabled in the profile, the key is that of the account chosen for the session, and an
// exhausted pool answers locally (see "Account pool" in docs/PROVIDER-WORKERS.md). A profile model whose
// wireApi is chat-completions or responses gets its requests and answers translated (lib/wire.cjs).
//
// Options (command line wins over OMC_PROVIDER_PROXY_<NAME> environment variables, which win
// over the profile selected with --profile, which wins over the defaults below):
//   --profile NAME            take baseUrl, accounts and proxy.* from this provider profile
//   --profiles-file PATH      profile file that --profile reads (the control command passes it to the server)
//   --role interactive|worker gateway of the sessions (default) or of the provider workers (upstream worker.baseUrl,
//                             state dir <profile state dir>/proxy-worker, a free port unless one is given)
//   --upstream URL            provider base URL (https, or http on a loopback host)
//   --api-key-command PATH    executable that prints the key (no shell, 10 s limit)
//   --api-key-file PATH       file that holds the key
//   --api-key-env NAME        variable of the server environment that holds the key
//   --state-dir DIR           state directory (env OMC_PROVIDER_PROXY_DIR; with a profile:
//                             <profile state dir>/proxy)
//   --port N                  loopback port, 0 asks the OS (default 33177)
//   --max-concurrency N       requests in flight to the provider (default 4)
//   --idle-timeout SECONDS    stop after this idle time, 0 = never (default 0)
//   --retry-max-attempts N    retries after the first attempt, 0 = unlimited (default 0)
//   --retry-base-delay-ms N, --retry-max-delay-ms N, --retry-after-cap-ms N, --retry-jitter-ms N
//   --max-body-bytes N, --held-body-cap-bytes N, --connect-timeout-ms N,
//   --response-header-timeout-ms N, --stop-grace-ms N, --log-max-bytes N
//   --client-token auto|none|TOKEN   see "Client token" below (default auto)
//   --non-retryable-pattern REGEX    repeatable; a 429/5xx body that matches is not retried
//   --record-headers-file PATH       one JSON row per provider answer to POST /v1/messages, with the
//                                    retry and rate-limit headers only (off by default)
//   --no-host-check           accept any Host header
//
// Client token: with "auto" the control command creates <state dir>/client-token (mode 0600)
// the first time and the server requires it as "Authorization: Bearer <token>" or "x-api-key".
// An explicit token is written to the same file. With "none" no token is required and clients
// use a fixed placeholder. The server reads the token and the key itself; neither appears in
// a command line.
//
// Exit codes: 0 ok; 1 failure (not ready, port in use, not running for status); 2 bad
// configuration or usage; 3 no usable key, or a start already in progress.

import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pipeline, Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const require = createRequire(import.meta.url);
const { mask } = require('./lib/redact.cjs');
const { loadUserSwitches } = require('./lib/user-switches.cjs');
const { ProfileError, accountsOf, isKeyless, isPrivateNetworkHost, loadProfile, stateDirOf, expandHome, LOOPBACK_HOSTS } = require('./lib/profile.cjs');
const proxyState = require('./lib/proxy-state.cjs');
const vision = require('./lib/vision.cjs');
const clawrouter = require('./lib/clawrouter.cjs');
const kiroWire = require('./lib/kiro-wire.cjs');
const accountsLib = require('./lib/accounts.cjs');
const { obtainKey, keySourcesOf, readAccountKeys } = require('./lib/key-source.cjs');
const { responseClass } = require('./lib/failure-class.cjs');
const { FAILURE_CLASSES, ACCOUNT_REASONS } = require('./lib/vocab.cjs');
const wire = require('./lib/wire.cjs');
const routerLib = require('./lib/router.cjs');
const moa = require('./lib/moa.cjs');
const { createOutageBreaker, hasThinkingBlock, mapModel, parseBody, replaceModel } = require('./lib/fallback-route.cjs');
const { SETTINGS_FILE, parseTimeoutMs, readVisionSettings } = vision;

const SELF = fileURLToPath(import.meta.url);

// Fixed unprivileged port: long-lived clients cache the proxy URL, so it must survive restarts.
const DEFAULT_PORT = 33177;
const MIB = 1024 * 1024;
// Ping interval of a translated stream, and the number of client sessions whose tool id tables are kept.
const PING_INTERVAL_MS = 1000;
const MAX_TOOL_SESSIONS = 256;

// name: [flag, environment suffix, minimum, maximum]; defaults in DEFAULTS.
const INT_OPTIONS = {
  port: ['--port', 'PORT', 0, 65535],
  maxConcurrency: ['--max-concurrency', 'MAX_CONCURRENCY', 1, 100000],
  idleTimeoutSeconds: ['--idle-timeout', 'IDLE_TIMEOUT', 0, 2 ** 31],
  retryMaxAttempts: ['--retry-max-attempts', 'RETRY_MAX_ATTEMPTS', 0, 2 ** 31],
  retryBaseDelayMs: ['--retry-base-delay-ms', 'RETRY_BASE_DELAY_MS', 1, 2 ** 31],
  retryMaxDelayMs: ['--retry-max-delay-ms', 'RETRY_MAX_DELAY_MS', 1, 2 ** 31],
  retryAfterCapMs: ['--retry-after-cap-ms', 'RETRY_AFTER_CAP_MS', 0, 2 ** 31],
  retryJitterMs: ['--retry-jitter-ms', 'RETRY_JITTER_MS', 0, 2 ** 31],
  maxBufferedBodyBytes: ['--max-body-bytes', 'MAX_BODY_BYTES', 1, 2 ** 40],
  heldBodyCapBytes: ['--held-body-cap-bytes', 'HELD_BODY_CAP_BYTES', 1, 2 ** 31],
  connectTimeoutMs: ['--connect-timeout-ms', 'CONNECT_TIMEOUT_MS', 1, 2 ** 31],
  responseHeaderTimeoutMs: ['--response-header-timeout-ms', 'RESPONSE_HEADER_TIMEOUT_MS', 1, 2 ** 31],
  stopGraceMs: ['--stop-grace-ms', 'STOP_GRACE_MS', 0, 2 ** 31],
  logMaxBytes: ['--log-max-bytes', 'LOG_MAX_BYTES', 1, 2 ** 40],
  visionTimeoutMs: ['--vision-timeout', 'VISION_TIMEOUT', 1, 2 ** 31],
};

const DEFAULTS = Object.freeze({
  port: DEFAULT_PORT,
  maxConcurrency: 4,
  idleTimeoutSeconds: 0,
  retryMaxAttempts: 0,
  retryBaseDelayMs: 1000,
  retryMaxDelayMs: 30000,
  retryAfterCapMs: 120000,
  retryJitterMs: 0,
  maxBufferedBodyBytes: 64 * MIB,
  heldBodyCapBytes: 64 * 1024,
  connectTimeoutMs: 30000,
  responseHeaderTimeoutMs: 300000,
  stopGraceMs: 2000,
  logMaxBytes: 8 * MIB,
  visionTimeoutMs: 30000,
});

const STRING_FLAGS = {
  '--profile': 'profile',
  '--upstream': 'upstream',
  '--api-key-command': 'apiKeyCommand',
  '--api-key-file': 'apiKeyFile',
  '--api-key-env': 'apiKeyEnv',
  '--state-dir': 'stateDir',
  '--role': 'role',
  '--client-token': 'clientToken',
  '--client-token-file': 'clientTokenFile',
  '--profiles-file': 'profilesFile',
  '--record-headers-file': 'recordHeadersFile',
  '--timeout': 'timeout',
  '--model': 'model',
};
const BOOLEAN_FLAGS = { '--no-host-check': 'noHostCheck', '--json': 'json' };
const ENV_PREFIX = 'OMC_PROVIDER_PROXY_';

const START_WAIT_MS = 15000;
const START_POLL_MS = 200;
const LOCK_WAIT_MS = 5000;
const STOP_WAIT_MS = 3000;
const STOP_POLL_MS = 100;
const HEALTH_TIMEOUT_MS = 1000;
// Benches the account pool sets when the provider names no reset: a rejected key, and a billing refusal.
const AUTH_REJECTED_BENCH_MS = 60 * 60 * 1000;
const BILLING_BENCH_MS = 24 * 60 * 60 * 1000;
const DECODE_LIMIT_BYTES = MIB;
const LOG_BODY_BYTES = 512;
const EXIT = Object.freeze({ OK: 0, FAILURE: 1, CONFIG: 2, MISSING: 3 });

class OptionError extends Error {}

// --- pure helpers (exported for tests) ----------------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade',
]);
// Removed from every upstream request: hop-by-hop headers, headers the proxy recomputes or
// replaces, credentials of the client and forwarding headers. "expect" is answered by the
// proxy itself before the body is read, so it is not forwarded.
const REQUEST_DROPPED = new Set([
  ...HOP_BY_HOP, 'host', 'content-length', 'cookie', 'authorization', 'x-api-key', 'x-forwarded-for',
  'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'via', 'expect', 'x-omc-accounts-token',
]);

function connectionTokens(value) {
  return String(value ?? '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
}

// Headers for the upstream request: client headers minus the dropped ones, the upstream Host,
// the real key as Authorization (and as x-api-key only when the client used that header). Without a key (apiKey none) no credential is sent.
export function buildUpstreamHeaders(clientHeaders, upstreamHost, key, bodyLength, method) {
  const named = new Set(connectionTokens(clientHeaders.connection));
  const out = {};
  for (const [name, value] of Object.entries(clientHeaders)) {
    const lower = name.toLowerCase();
    if (REQUEST_DROPPED.has(lower) || named.has(lower)) continue;
    out[lower] = value;
  }
  out.host = upstreamHost;
  if (key) {
    out.authorization = `Bearer ${key}`;
    if (Object.keys(clientHeaders).some((name) => name.toLowerCase() === 'x-api-key')) out['x-api-key'] = key;
  }
  if (bodyLength > 0 || ['POST', 'PUT', 'PATCH'].includes(method)) out['content-length'] = String(bodyLength);
  return out;
}

// Provider headers kept with a quota answer for the local replay. The replay sends the decoded text, so the encoding and
// length headers are left out.
function keptHeaders(rawHeaders) {
  const flat = filterResponseHeaders(rawHeaders);
  const out = [];
  for (let i = 0; i < flat.length; i += 2) {
    if (!['content-encoding', 'content-length'].includes(flat[i].toLowerCase())) out.push(flat[i], flat[i + 1]);
  }
  return out;
}

// Value of the session affinity header: the first 16 hex characters of sha256 of the Claude Code session id, so the provider's router
// keeps one session on one backend without seeing the id. The idea comes from crush (BSL); this code is our own.
function sessionAffinityValue(sessionId) {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
}

// The profile's extraBody merged into a /v1/messages request body. Other requests, and bodies that are not a JSON object, pass unchanged.
function withExtraBody(method, pathOnly, payload, extra) {
  if (method !== 'POST' || pathOnly !== '/v1/messages' || Object.keys(extra).length === 0) return payload;
  let parsed;
  try {
    parsed = JSON.parse(payload.toString('utf8'));
  } catch {
    return payload;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return payload;
  return Buffer.from(JSON.stringify({ ...parsed, ...extra }));

}

// Flat [name, value, ...] list of provider response headers without hop-by-hop headers.
export function filterResponseHeaders(rawHeaders) {
  let named = new Set();
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'connection') named = new Set([...named, ...connectionTokens(rawHeaders[i + 1])]);
  }
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const lower = rawHeaders[i].toLowerCase();
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue;
    out.push(rawHeaders[i], rawHeaders[i + 1]);
  }
  return out;
}

// Delay of the n-th retry (n = retries already done) without Retry-After. Never zero or
// negative for a base of at least 1, and never an overflow: the exponent is bounded.
export function backoffDelayMs(n, baseMs, maxMs) {
  const exponent = Math.min(Math.max(0, Math.trunc(Number(n) || 0)), 62);
  return Math.min(baseMs * 2 ** exponent, maxMs);
}

// Delay requested by a Retry-After header (integer seconds or an HTTP date), clamped to
// [0, capMs]; null when the header is missing or unreadable. A date in the past counts as 0.
export function retryAfterDelayMs(value, capMs, nowMs = Date.now()) {
  if (value === undefined || value === null) return null;
  const text = String(Array.isArray(value) ? value[0] : value).trim();
  if (text === '') return null;
  let ms;
  if (/^\d+$/.test(text)) {
    ms = Number(text) * 1000;
  } else {
    if (!/[A-Za-z]/.test(text)) return null; // an HTTP date has day and month names
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    ms = at - nowMs;
  }
  return Math.min(Math.max(ms, 0), capMs);
}

// Whole seconds from now until resetAt (rounded up, never negative); 60 when there is no reset to wait for.
export function retryAfterSecondsUntil(resetAt, nowMs = Date.now()) {
  if (resetAt === null || resetAt === undefined) return 60;
  return Math.max(0, Math.ceil((resetAt - nowMs) / 1000));
}

// Text of a held provider body for pattern matching, or null when it cannot be decoded.
// Truncated compressed bodies are decoded as far as possible. maxOutputLength bounds the decoded body:
// the diagnostic-preview limit by default, or the caller's body limit for a full response.
export function decodeBody(buffer, contentEncoding, maxOutputLength = DECODE_LIMIT_BYTES) {
  const encodings = connectionTokens(contentEncoding).filter((e) => e !== 'identity').reverse();
  let data = buffer;
  for (const encoding of encodings) {
    try {
      if (encoding === 'gzip' || encoding === 'x-gzip') {
        data = zlib.gunzipSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength });
      } else if (encoding === 'deflate') {
        try {
          data = zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength });
        } catch {
          data = zlib.inflateRawSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength });
        }
      } else if (encoding === 'br') {
        data = zlib.brotliDecompressSync(data, {
          finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH,
          maxOutputLength,
        });
      } else {
        return null;
      }
    } catch {
      return null;
    }
  }
  return data.toString('utf8');
}

// True when a retryable-status body matches a non-retryable pattern (permanent failure).
// An undecodable body is unrecognized, which means retryable.
export function isPermanentFailure(buffer, contentEncoding, patterns) {
  if (patterns.length === 0) return false;
  const text = decodeBody(buffer, contentEncoding);
  return text !== null && patterns.some((pattern) => pattern.test(text));
}

const JSON_SECRET_FIELD = /("[^"\\]*(?:api[_-]?key|authorization|token|bearer)[^"\\]*"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/gi;

// Text safe to log: exact known secrets, credential-looking JSON fields and generic secret patterns.
export function redactText(text, secrets = []) {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('[REDACTED]');
  }
  return mask(out.replace(JSON_SECRET_FIELD, '$1"[REDACTED]"'));
}

const isLoopbackHostname = (hostname) => LOOPBACK_HOSTS.includes(hostname) || hostname === '::1';

// Parsed upstream URL. https is required, except http on a loopback host, or on a private network host when no key is sent (noKey).
// A URL from the environment must be loopback so a stray exported variable cannot redirect the real key.
export function parseUpstream(value, { fromEnv = false, noKey = false } = {}) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new OptionError('upstream is not a valid URL');
  }
  if (url.username || url.password) throw new OptionError('upstream must not contain credentials');
  if (url.search || url.hash) throw new OptionError('upstream must not contain a query or a fragment');
  const loopback = isLoopbackHostname(url.hostname);
  const plainOk = loopback || (noKey && isPrivateNetworkHost(url.hostname));
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && plainOk)) {
    throw new OptionError('upstream must use https (http is allowed only for a loopback host, or for a private network host without a key)');
  }
  if (fromEnv && !loopback) throw new OptionError('an upstream given through the environment must be a loopback address');
  const basePath = url.pathname.replace(/\/+$/, '');
  return { url, basePath, target: `${url.origin}${basePath}` };
}

// --- option resolution ----------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { command: argv[0], flags: {}, patterns: [] };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (BOOLEAN_FLAGS[arg]) {
      out.flags[BOOLEAN_FLAGS[arg]] = true;
    } else if (arg === '--non-retryable-pattern' || STRING_FLAGS[arg] || Object.values(INT_OPTIONS).some((o) => o[0] === arg)) {
      if (typeof argv[i + 1] !== 'string') throw new OptionError(`${arg} needs a value`);
      const value = argv[++i];
      if (arg === '--non-retryable-pattern') out.patterns.push(value);
      else if (STRING_FLAGS[arg]) out.flags[STRING_FLAGS[arg]] = value;
      else out.flags[Object.keys(INT_OPTIONS).find((k) => INT_OPTIONS[k][0] === arg)] = value;
    } else {
      throw new OptionError(`unknown argument: ${arg}`);
    }
  }
  return out;
}

const nonEmpty = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

function parseInteger(name, raw, min, max) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new OptionError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return Number(text);
}

function loadProfileOption(parsed, env) {
  const name = nonEmpty(parsed.flags.profile) ?? nonEmpty(env[`${ENV_PREFIX}PROFILE`]);
  if (!name) return null;
  try {
    return loadProfile(env, { name, file: nonEmpty(parsed.flags.profilesFile) ?? undefined }).profile;
  } catch (error) {
    if (error instanceof ProfileError) throw new OptionError(error.message);
    throw error;
  }
}

// The gateway of the interactive sessions (default) or of the provider workers (--role worker, with worker.baseUrl as its upstream).
function roleOf(parsed) {
  const role = nonEmpty(parsed.flags.role) ?? 'interactive';
  if (role !== 'interactive' && role !== 'worker') throw new OptionError('--role must be interactive or worker');
  return role;
}

function resolveStateDir(parsed, env, profile) {
  const role = roleOf(parsed);
  // OMC_PROVIDER_PROXY_DIR pins the interactive gateway only; the worker gateway keeps its own state directory.
  const explicit = nonEmpty(parsed.flags.stateDir) ?? (role === 'interactive' ? nonEmpty(env.OMC_PROVIDER_PROXY_DIR) : null);
  if (explicit) return resolve(expandHome(explicit));
  if (profile) return proxyState.proxyDir(profile, env, role);
  throw new OptionError('no state directory: use --profile, --state-dir or OMC_PROVIDER_PROXY_DIR');
}

// Upstream and key of every profile that a mixture-of-agents reference names. Read only with OMC_MOA=1.
function resolveMoaTargets(profile, env) {
  const targets = new Map();
  if (!profile || env.OMC_MOA !== '1') return targets;
  for (const preset of Object.values(profile.moa.presets)) {
    // A disabled preset is never asked, so its reference profiles are not read and need no key.
    if (!preset.enabled) continue;
    for (const slot of preset.reference_models) {
      if (!slot.profile) continue;
      if (targets.has(slot.profile)) continue;
      let other;
      try {
        other = loadProfile(env, { name: slot.profile, file: profile.file }).profile;
      } catch (error) {
        if (error instanceof ProfileError) throw new OptionError(error.message);
        throw error;
      }
      const keyless = isKeyless(other);
      const key = obtainKey({ ...keySourcesOf(accountsOf(other)[0].key), none: keyless }, env);
      if (key.error) throw new OptionError(`moa reference profile "${slot.profile}": ${key.error}`);
      targets.set(slot.profile, {
        upstream: parseUpstream(other.baseUrl, { noKey: keyless }), key: key.key, keyless, extraHeaders: other.extraHeaders, extraBody: other.extraBody, models: other.models,
      });
    }
  }
  return targets;
}

// The fallback profile of the gateway, read with the environment of the fallback profile (see fallbackEnvOf). A fallback that fails to
// load for a reason inside that profile is not an error of the gateway: the gateway starts without the fallback route and warns.
// The name is checked by the load of the main profile, so it always names a defined profile here.
function fallbackProfileOf(profile, env) {
  try {
    return { profile: loadProfile(fallbackEnvOf(env), { name: profile.accountPool.fallbackProfile, file: profile.file, onWarning: () => {} }).profile, warning: null };
  } catch (error) {
    if (error instanceof ProfileError) {
      return {
        profile: null,
        warning: `the fallback profile ${profile.accountPool.fallbackProfile} is not used: ${error.message}; the gateway starts without the fallback route; fix that profile or remove accountPool.fallbackProfile, then stop and start the gateway when it runs`,
      };
    }
    throw error;
  }
}

// Complete server options. Layers: command line, environment, profile, defaults.
function resolveOptions(parsed, env) {
  const profile = loadProfileOption(parsed, env);
  const opts = { profile };
  opts.stateDir = resolveStateDir(parsed, env, profile);
  // The account pool serves the profile's accounts; without it the single key source below is used.
  opts.pool = Boolean(profile && profile.accountPool.enabled);

  const profileProxy = profile ? profile.proxy : {};
  const profileValues = {
    port: profileProxy.port ?? undefined,
    maxConcurrency: profileProxy.maxConcurrency,
    idleTimeoutSeconds: profileProxy.idleTimeoutSeconds,
    retryMaxAttempts: profileProxy.retryMaxAttempts,
    retryBaseDelayMs: profileProxy.retryBaseDelayMs,
    retryMaxDelayMs: profileProxy.retryMaxDelayMs,
    retryAfterCapMs: profileProxy.retryAfterCapMs,
    retryJitterMs: profileProxy.retryJitterMs,
    maxBufferedBodyBytes: profileProxy.maxBufferedBodyBytes,
    heldBodyCapBytes: profileProxy.heldBodyCapBytes,
    connectTimeoutMs: profileProxy.connectTimeoutMs,
    responseHeaderTimeoutMs: profileProxy.responseHeaderTimeoutMs,
    stopGraceMs: profileProxy.stopGraceMs,
    logMaxBytes: profileProxy.logMaxBytes,
    visionTimeoutMs: profile ? profile.vision.timeoutMs : undefined,
  };
  const role = roleOf(parsed);
  for (const [name, [flag, suffix, min, max]] of Object.entries(INT_OPTIONS)) {
    const raw = parsed.flags[name] ?? nonEmpty(env[ENV_PREFIX + suffix]);
    if (raw !== undefined && raw !== null) opts[name] = parseInteger(flag, raw, min, max);
    // The worker gateway takes a free port unless one is given on the command line or in the environment: the fixed default
    // and proxy.port belong to the interactive gateway, so both gateways can run at once.
    else if (name === 'port' && role === 'worker') opts[name] = 0;
    else opts[name] = profileValues[name] ?? DEFAULTS[name];
  }
  if (opts.retryMaxDelayMs < opts.retryBaseDelayMs) opts.retryMaxDelayMs = opts.retryBaseDelayMs;

  // No key is sent when the profile is keyless (apiKey none) and no key source is given on the command line or in the environment.
  const keyOverride = [parsed.flags.apiKeyCommand, parsed.flags.apiKeyFile, parsed.flags.apiKeyEnv, env[`${ENV_PREFIX}API_KEY_COMMAND`], env[`${ENV_PREFIX}API_KEY_FILE`], env[`${ENV_PREFIX}API_KEY_ENV`]].some(nonEmpty);
  const noKey = Boolean(profile) && isKeyless(profile) && !keyOverride;

  // Upstream: command line, then the environment (loopback only), then the profile.
  const testUpstream = nonEmpty(env[`${ENV_PREFIX}TEST_UPSTREAM`]);
  const envUpstream = nonEmpty(env[`${ENV_PREFIX}UPSTREAM`]);
  let upstream;
  if (nonEmpty(parsed.flags.upstream)) upstream = parseUpstream(parsed.flags.upstream, { noKey });
  else if (role === 'worker') {
    // The worker gateway sends to worker.baseUrl and ignores the provider-wide environment upstreams: those belong to the interactive gateway.
    if (!profile || profile.worker.baseUrl === null) throw new OptionError('--role worker needs worker.baseUrl in the profile (or --upstream)');
    upstream = parseUpstream(profile.worker.baseUrl, { noKey });
  }
  else if (testUpstream) upstream = parseUpstream(testUpstream, { fromEnv: true });
  else if (envUpstream) upstream = parseUpstream(envUpstream, { fromEnv: true });
  else if (profile) upstream = parseUpstream(profile.baseUrl, { noKey });
  else throw new OptionError('no upstream: use --upstream, OMC_PROVIDER_PROXY_UPSTREAM or --profile');
  opts.upstream = upstream;

  // Key sources, resolved independently. The server tries command, file, environment variable.
  // Used without the account pool only; the pool reads the key of every account from its own source.
  const fromProfile = profile ? accountsOf(profile)[0].key : {};
  opts.keySources = {
    command: nonEmpty(parsed.flags.apiKeyCommand) ?? nonEmpty(env[`${ENV_PREFIX}API_KEY_COMMAND`]) ?? fromProfile.command ?? null,
    file: nonEmpty(parsed.flags.apiKeyFile) ?? nonEmpty(env[`${ENV_PREFIX}API_KEY_FILE`]) ?? fromProfile.file ?? null,
    env: nonEmpty(parsed.flags.apiKeyEnv) ?? nonEmpty(env[`${ENV_PREFIX}API_KEY_ENV`]) ?? fromProfile.env ?? null,
    none: noKey,
  };

  let patterns = parsed.patterns;
  if (patterns.length === 0 && nonEmpty(env[`${ENV_PREFIX}NON_RETRYABLE_PATTERNS`])) {
    try {
      patterns = JSON.parse(env[`${ENV_PREFIX}NON_RETRYABLE_PATTERNS`]);
    } catch {
      throw new OptionError(`${ENV_PREFIX}NON_RETRYABLE_PATTERNS must be a JSON array of strings`);
    }
    if (!Array.isArray(patterns) || patterns.some((p) => typeof p !== 'string')) {
      throw new OptionError(`${ENV_PREFIX}NON_RETRYABLE_PATTERNS must be a JSON array of strings`);
    }
  }
  if (patterns.length === 0 && profile) patterns = profileProxy.nonRetryableBodyPatterns ?? [];
  opts.patternSources = patterns;
  try {
    opts.patterns = patterns.map((p) => new RegExp(p, 'i'));
  } catch {
    throw new OptionError('a non-retryable pattern is not a valid regular expression');
  }

  opts.hostCheck = parsed.flags.noHostCheck ? false : (profile ? profileProxy.hostCheck !== false : true);
  opts.clientToken = nonEmpty(parsed.flags.clientToken) ?? nonEmpty(env[`${ENV_PREFIX}CLIENT_TOKEN`]) ?? (profile ? profileProxy.clientToken : null) ?? 'auto';
  if (!['auto', 'none'].includes(opts.clientToken) && !/^[A-Za-z0-9._~+/=-]{8,}$/.test(opts.clientToken)) {
    throw new OptionError('the client token must be auto, none or at least 8 characters of A-Z a-z 0-9 . _ ~ + / = -');
  }
  opts.clientTokenFile = nonEmpty(parsed.flags.clientTokenFile);
  const recordHeaders = nonEmpty(parsed.flags.recordHeadersFile) ?? nonEmpty(env[`${ENV_PREFIX}RECORD_HEADERS_FILE`]);
  opts.recordHeadersFile = recordHeaders ? resolve(expandHome(recordHeaders)) : null;
  opts.moaEnabled = env.OMC_MOA === '1';
  opts.moaTargets = resolveMoaTargets(profile, env);
  opts.fallbackWarning = null;
  opts.fallbackProfile = null;
  if (opts.pool && profile.accountPool.fallbackProfile) {
    const fallback = fallbackProfileOf(profile, env);
    if (fallback.profile) {
      checkFallbackStateDir(profile, fallback.profile, env);
      opts.fallbackProfile = fallback.profile;
    } else {
      opts.fallbackWarning = fallback.warning;
    }
  }
  return opts;
}
function fileStamp(file) {
  try {
    const st = statSync(file, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}`;
  } catch {
    return '';
  }
}

// The accounts of a pool profile, with their keys in memory only. The profile file is reread before a selection when its
// inode, size or mtime changed: a removed account is dropped, a new one or one with a changed key source is read, and the
// keys of the others stay. A file that cannot be reread keeps the accounts it had. secrets lists every key and the client
// token for redactText. Failures are reported by account id only.
function createAccountPool(profile, env, clientToken, log) {
  const keys = new Map();
  const sources = new Map();
  const secrets = [];
  let loaded = profile;
  let view = null;
  let note = log;
  let stamp = fileStamp(profile.file);

  const publish = () => {
    secrets.splice(0, secrets.length, ...keys.values(), ...(clientToken ? [clientToken] : []));
    view = { ...loaded, accounts: accountsOf(loaded).filter((account) => keys.has(account.id)) };
  };
  const adopt = (next) => {
    const defs = new Map(accountsOf(next).map((account) => [account.id, JSON.stringify(account.key)]));
    for (const id of [...keys.keys()]) {
      if (sources.get(id) !== defs.get(id)) keys.delete(id);
    }
    for (const id of [...sources.keys()]) {
      if (!defs.has(id)) sources.delete(id);
    }
    for (const account of accountsOf(next)) {
      if (keys.has(account.id)) continue;
      const result = obtainKey(keySourcesOf(account.key), env);
      if (result.key) keys.set(account.id, result.key);
      else note(`account ${account.id} has no usable key: ${result.error}`);
      sources.set(account.id, defs.get(account.id));
    }
    loaded = next;
    publish();
  };
  adopt(profile);

  return {
    secrets,
    setLog(logFn) {
      note = logFn;
    },
    usableCount: () => keys.size,
    accountCount: () => (view ? view.accounts.length : 0),
    view: () => view,
    key: (id) => keys.get(id),
    refresh() {
      const now = fileStamp(loaded.file);
      if (now === stamp) return;
      stamp = now;
      try {
        adopt(loadProfile(env, { name: loaded.name, file: loaded.file, onWarning: () => {} }).profile);
      } catch (error) {
        note(`account profile not reloaded: ${error.code ?? 'error'}`);
      }
    },
    // Reads the key of one account again from its source (after a rejection). Returns whether a key was read.
    reread(id) {
      const account = accountsOf(loaded).find((entry) => entry.id === id);
      if (!account) return false;
      keys.delete(id);
      const result = obtainKey(keySourcesOf(account.key), env);
      if (result.key) keys.set(id, result.key);
      publish();
      return Boolean(result.key);
    },
  };
}

// --- files ---------------------------------------------------------------------------------------

function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}

function readInteger(file) {
  try {
    const text = readFileSync(file, 'utf8').trim();
    return /^\d+$/.test(text) ? Number(text) : NaN;
  } catch {
    return NaN;
  }
}

function readCounters(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'counters.json'), 'utf8'));
  } catch {
    return null;
  }
}

function removeStateFiles(dir) {
  for (const name of ['proxy.pid', 'proxy.port', 'proxy.target']) {
    try {
      unlinkSync(join(dir, name));
    } catch { /* already gone */ }
  }
}

// Response headers that describe retries and rate limits; no other response header is recorded.
const RECORDED_ANSWER_HEADER = /^(?:retry-after|x-should-retry)$|^anthropic-ratelimit-/;

// One JSON row per provider answer to POST /v1/messages (--record-headers-file): the agent id of
// the request, whether it carried a session id, the status and the recorded answer headers. Every
// value goes through redactText, so a known secret never reaches the file, even when the provider
// echoes it. A write failure is logged and never changes the answer to the client.
function recordAnswer(file, secrets, logger, requestHeaders, status, answerHeaders) {
  const headers = {};
  for (const [name, value] of Object.entries(answerHeaders)) {
    if (RECORDED_ANSWER_HEADER.test(name)) headers[name] = redactText(String(value), secrets);
  }
  const agentId = requestHeaders['x-claude-code-agent-id'];
  const row = {
    ts: new Date().toISOString(),
    status,
    agentId: typeof agentId === 'string' ? redactText(agentId, secrets) : null,
    sessionIdPresent: requestHeaders['x-claude-code-session-id'] !== undefined,
    responseHeaders: headers,
  };
  try {
    appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (error) {
    logger.line(`answer record write failed: ${error.code ?? 'error'}`);
  }
}

function createLogger(dir, maxBytes, secretsOf) {
  const file = join(dir, 'proxy.log');
  let size = 0;
  try {
    size = statSync(file).size;
    chmodSync(file, 0o600);
  } catch { /* new file */ }
  return {
    line(text) {
      const data = `${new Date().toISOString()} ${redactText(text, secretsOf())}\n`;
      const bytes = Buffer.byteLength(data);
      try {
        if (size > 0 && size + bytes > maxBytes) {
          renameSync(file, `${file}.1`);
          size = 0;
        }
        appendFileSync(file, data, { mode: 0o600 });
        size += bytes;
      } catch { /* a log failure never stops the proxy */ }
    },
  };
}

// --- server ---------------------------------------------------------------------------------------

// Global FIFO gate. acquire() resolves with a release function (safe to call twice) or rejects
// when the signal aborts while the request is still queued.
// limit: a number, or a function that returns the current limit.
function createGate(limit) {
  const maxActive = typeof limit === 'function' ? limit : () => limit;
  let active = 0;
  const queue = [];
  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      pump();
    };
  };
  function pump() {
    while (active < maxActive() && queue.length > 0) {
      const waiter = queue.shift();
      active++;
      waiter.resolve(makeRelease());
    }
  }
  return {
    get active() { return active; },
    get queued() { return queue.length; },
    acquire(signal) {
      if (signal.aborted) return Promise.reject(new Error('aborted'));
      if (active < maxActive() && queue.length === 0) {
        active++;
        return Promise.resolve(makeRelease());
      }
      return new Promise((resolveWaiter, reject) => {
        const waiter = { resolve: resolveWaiter };
        queue.push(waiter);
        signal.addEventListener('abort', () => {
          const index = queue.indexOf(waiter);
          if (index >= 0) {
            queue.splice(index, 1);
            reject(new Error('aborted'));
          }
        }, { once: true });
      });
    },
  };
}

function sleep(ms, signal) {
  return new Promise((done) => {
    if (signal.aborted) return done(false);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      done(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      done(false);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

const errorBody = (message) => ({ type: 'error', error: { type: 'proxy_error', message } });
const wireErrorBody = (status, message) => ({ type: 'error', error: { type: status >= 500 ? 'api_error' : 'invalid_request_error', message } });

// wire translation (profile models with wireApi other than anthropic) ------------------------------

// The model entries of a profile as the wire translation reads them: the tiers, and the extra models only while the vision
// bridge is on (lib/wire.cjs entriesOf). With the switch off an extra model changes no request.
// bridgeOn defaults to the profile's own vision switch; the fallback route also passes the main profile's switch, because toFallback runs the fallback's bridge when the main one is on.
const routeModels = (profile, bridgeOn = profile.router.visionModel) => ({ ...profile.models, extra: bridgeOn ? profile.extraModels : {} });

// The translation of one client request, or null when the request goes to the provider unchanged.
function wireRoute(models, method, pathOnly, body, ids) {
  if (method !== 'POST' || pathOnly !== '/v1/messages' || !wire.usesTranslation(models)) return null;
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const wireApi = wire.wireApiFor(models, parsed.model);
  if (wireApi === 'anthropic') return null;
  const toolShim = wireApi !== 'kiro' && wire.toolShimFor(models, parsed.model);
  const prepared = wireApi === 'kiro' ? kiroWire.prepareRuntimeRequest(parsed, ids) : wire.prepareRequest(wireApi, parsed, ids, { toolShim });
  return {
    wireApi, path: prepared.path, body: Buffer.from(JSON.stringify(prepared.body)), model: parsed.model, stream: parsed.stream === true, ids,
    // The answer is read for calls only when the request offers tools (tool_choice none offers none).
    toolShim: toolShim && wire.offersCalls(parsed),
  };
}

// Whole body of a provider answer, or null when it is larger than limit, breaks off before its end, or stays silent for idleMs.
function collectBody(stream, limit, idleMs) {
  return new Promise((done) => {
    const chunks = [];
    let size = 0;
    let idle = null;
    const finish = (value) => {
      clearTimeout(idle);
      done(value);
    };
    const arm = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        stream.destroy();
        finish(null);
      }, idleMs);
    };
    arm();
    stream.on('data', (chunk) => {
      arm();
      size += chunk.length;
      if (size > limit) {
        stream.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    stream.once('end', () => finish(Buffer.concat(chunks)));
    stream.once('error', () => finish(null));
    stream.once('close', () => {
      if (!stream.complete) finish(null);
    });
  });
}

// Sends a provider error answer in the Anthropic error envelope. The status and retry-after pass through; the text is decoded and redacted.
function sendTranslatedError(res, upstreamRes, buffer, secrets) {
  const text = decodeBody(buffer ?? Buffer.alloc(0), upstreamRes.headers['content-encoding']) ?? '';
  const failure = wire.classifyUpstreamError(upstreamRes.statusCode, text, (value) => redactText(value, secrets));
  const retryAfter = upstreamRes.headers['retry-after'];
  upstreamRes.destroy();
  sendJson(res, failure.status, { type: 'error', error: failure.error }, retryAfter ? { 'retry-after': retryAfter } : {});
}

// Streams a translated answer event by event. A ping goes out after a second without output, and a full client
// socket pauses the provider read until it drains. The provider may stay silent for idleMs at most (pings do not count);
// after that the answer ends with an error, unless its stop reason has arrived. The answer also ends as soon as the translator has finished, even while the
// provider keeps its connection open.
export function streamTranslated(res, upstreamRes, translator, idleMs) {
  return new Promise((done) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    let closed = false;
    // The ping timer is armed on every write, so a ping is due PING_INTERVAL_MS after the last output (a fixed interval
    // would fire before that whenever the first output comes late in its period).
    let pingTimer = null;
    const armPing = () => {
      clearTimeout(pingTimer);
      pingTimer = setTimeout(() => write(wire.PING_FRAME), PING_INTERVAL_MS);
    };
    let paused = false;
    let idle = null;
    const armIdle = () => {
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (paused) {
          armIdle();
          return;
        }
        // A stream that has named its stop reason is complete: the silence after it ends the answer, not as an error.
        if (!translator.stopKnown) {
          fail('upstream stream is silent');
          return;
        }
        write(translator.end(''));
        upstreamRes.destroy();
        close();
      }, idleMs);
    };
    const write = (text) => {
      if (!text || closed) return;
      armPing();
      if (!res.write(text)) {
        paused = true;
        upstreamRes.pause();
        res.once('drain', () => {
          paused = false;
          upstreamRes.resume();
          armIdle();
        });
      }
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(pingTimer);
      clearTimeout(idle);
      res.end();
      done();
    };
    // A failed stream ends with the translator's error event, and the provider stream is dropped.
    const fail = (reason) => {
      if (closed) return;
      write(translator.fail(reason));
      upstreamRes.destroy();
      close();
    };
    const decoder = new StringDecoder('utf8');
    write(translator.start());
    armIdle();
    upstreamRes.on('data', (chunk) => {
      if (closed) return;
      armIdle();
      let frame;
      try {
        // A binary translator (Kiro) takes the raw bytes; a text translator takes decoded text.
        frame = translator.push(translator.binary ? chunk : decoder.write(chunk));
      } catch {
        fail('translation failed');
        return;
      }
      write(frame);
      if (translator.finished) {
        upstreamRes.destroy();
        close();
      }
    });
    upstreamRes.once('end', () => {
      if (closed) return;
      let frame;
      try {
        frame = translator.end(translator.binary ? '' : decoder.end());
      } catch {
        fail('translation failed');
        return;
      }
      write(frame);
      close();
    });
    upstreamRes.once('error', () => fail('upstream stream failed'));
    upstreamRes.once('close', () => {
      if (!upstreamRes.complete) fail('upstream stream ended early');
    });
    res.once('close', () => {
      upstreamRes.destroy();
      close();
    });
  });
}

// The stream translator of a translated route. redact(text) removes the known secrets from every error text.
function translatorFor(route, redact) {
  if (route.wireApi === 'kiro') return new kiroWire.KiroStream(route.model, route.ids, redact);
  return wire.createStreamTranslator(route.wireApi, { model: route.model, ids: route.ids, redact, toolShim: route.toolShim });
}

// A Kiro 200 answer read to its first frame: its failure (null when the answer is fine) and the response to answer with.
async function kiroAnswer(real, timeoutMs) {
  const peeked = await kiroWire.peekException(real, timeoutMs);
  if (peeked.error) return { failure: peeked.error, upstreamRes: kiroFailureResponse(real, peeked.error) };
  return { failure: null, upstreamRes: peeked.relay };
}

// Stands in for a Kiro answer that failed inside its 200 stream: the failure's status, no headers, and the real response's destroy.
function kiroFailureResponse(real, failure) {
  return { statusCode: failure.status, headers: {}, rawHeaders: [], destroy: () => real.destroy() };
}

// Statuses the proxy retries: throttling and server errors.
const retryableStatus = (code) => code === 429 || (code >= 500 && code <= 599);

// The first use of a Kiro model prints one notice: its requests carry the Kiro CLI identity. The marker keeps it to one time.
function noteKiroFirstUse(stateDir) {
  const marker = join(stateDir, 'kiro-notice');
  if (existsSync(marker)) return;
  process.stderr.write('provider-proxy: Kiro requests carry the Kiro CLI identity (origin KIRO_CLI and the Kiro CLI client headers); the switch is OMC_KIRO=1\n');
  try {
    writeAtomic(marker, '\n');
  } catch {
    // The notice is repeated next time when the state directory cannot be written.
  }
}

// Answers a provider response to a translated request that is not retried.
async function answerTranslated(res, upstreamRes, route, opts, secrets) {
  const code = upstreamRes.statusCode;
  if (code < 200 || code > 299) {
    sendTranslatedError(res, upstreamRes, await collectBody(upstreamRes, opts.maxBufferedBodyBytes, opts.responseHeaderTimeoutMs), secrets);
    return;
  }
  // A translated request asks for an unencoded answer. A stream is read as text, so an encoded one is refused.
  if (route.stream) {
    if (connectionTokens(upstreamRes.headers['content-encoding']).some((token) => token !== 'identity')) {
      upstreamRes.destroy();
      sendJson(res, 502, wireErrorBody(502, 'upstream stream is encoded'));
      return;
    }
    await streamTranslated(res, upstreamRes, translatorFor(route, (text) => redactText(text, secrets)), opts.responseHeaderTimeoutMs);
    return;
  }
  const buffer = await collectBody(upstreamRes, opts.maxBufferedBodyBytes, opts.responseHeaderTimeoutMs);
  try {
    if (buffer === null) throw new wire.WireError('upstream answer is too large or broke off', 502);
    if (route.wireApi === 'kiro') {
      sendJson(res, 200, kiroWire.aggregate(buffer, route.model, route.ids, (text) => redactText(text, secrets)));
      return;
    }
    const text = decodeBody(buffer, upstreamRes.headers['content-encoding']);
    if (text === null) throw new wire.WireError('upstream answer could not be decoded', 502);
    sendJson(res, 200, wire.toAnthropicResponse(route.wireApi, JSON.parse(text), route.model, route.ids, (value) => redactText(value, secrets), { toolShim: route.toolShim }));
  } catch (error) {
    const status = error instanceof wire.WireError ? error.status : 502;
    const message = error instanceof wire.WireError ? error.message : 'upstream answer could not be translated';
    sendJson(res, status, wireErrorBody(status, redactText(message, secrets)));
  }
}

function sameToken(given, expected) {
  const a = createHash('sha256').update(String(given)).digest();
  const b = createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

function presentedTokens(headers) {
  const tokens = [];
  const auth = headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    tokens.push(match ? match[1].trim() : auth.trim());
  }
  if (typeof headers['x-api-key'] === 'string') tokens.push(headers['x-api-key'].trim());
  if (typeof headers['x-omc-accounts-token'] === 'string') tokens.push(headers['x-omc-accounts-token'].trim());
  return tokens;
}

// One attempt: sends the buffered request and resolves when response headers arrive.
// Resolves { res } with the unread response, { failure: 'transport' | 'timeout' | 'invalid' } or { aborted: true }.
function attemptOnce(ctx, headers, body, signal) {
  const { upstream, opts } = ctx;
  return new Promise((done) => {
    if (signal.aborted) return done({ aborted: true });
    let settled = false;
    let connectTimer = null;
    let headerTimer = null;
    let req = null;
    const clear = () => {
      clearTimeout(connectTimer);
      clearTimeout(headerTimer);
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      clear();
      done(value);
    };
    const onAbort = () => {
      settle({ aborted: true });
      if (req) req.destroy();
    };
    const fail = (kind) => {
      settle({ failure: kind });
      if (req) req.destroy();
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const tls = upstream.url.protocol === 'https:';
    const transport = tls ? https : http;
    // The affinity header is set per attempt; its value is derived from the session id only.
    const sent = ctx.sessionAffinityHeader && ctx.sessionId ? { ...headers, [ctx.sessionAffinityHeader]: sessionAffinityValue(ctx.sessionId) } : headers;
    try {
      req = transport.request({
        protocol: upstream.url.protocol,
        hostname: upstream.url.hostname.replace(/^\[|\]$/g, ''),
        port: upstream.url.port || (tls ? 443 : 80),
        path: ctx.path,
        method: ctx.method,
        headers: sent,
        agent: false,
      }, (res) => {
        clear();
        settle({ res });
        res.once('close', () => signal.removeEventListener('abort', onAbort));
      });
    } catch (error) {
      // A header value Node refuses is the same on every attempt: answer once instead of retrying.
      return fail(error && (error.code === 'ERR_INVALID_CHAR' || error.code === 'ERR_HTTP_INVALID_HEADER_VALUE') ? 'invalid' : 'transport');
    }
    req.on('socket', (socket) => {
      if (!socket.connecting) return;
      connectTimer = setTimeout(() => fail('timeout'), opts.connectTimeoutMs);
      socket.once(tls ? 'secureConnect' : 'connect', () => clearTimeout(connectTimer));
    });
    req.on('finish', () => {
      headerTimer = setTimeout(() => fail('timeout'), opts.responseHeaderTimeoutMs);
    });
    req.on('error', () => {
      if (!settled) fail('transport');
    });
    req.end(body);
  });
}

// Reads at most capBytes of a held provider response and pauses it, so the caller can decide
// to drop it (retry) or to forward it (held bytes first, the rest streamed).
function readHeld(res, capBytes, timeoutMs) {
  return new Promise((done) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      res.removeListener('data', onData);
      res.removeListener('end', onEnd);
      res.removeListener('error', onBroken);
      res.removeListener('close', onBroken);
      done(value);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= capBytes) {
        res.pause();
        finish({ chunks, complete: false });
      }
    };
    const onEnd = () => finish({ chunks, complete: true });
    const onBroken = () => finish({ broken: true });
    const timer = setTimeout(() => {
      res.destroy();
      finish({ broken: true, timeout: true });
    }, timeoutMs);
    res.on('data', onData);
    res.once('end', onEnd);
    res.once('error', onBroken);
    res.once('close', onBroken);
  });
}

// Sends status, headers and body to the client. Held chunks go first, the rest of the
// provider response is streamed with backpressure. A provider failure after the headers
// destroys the client connection instead of truncating the answer.
function forward(res, upstreamRes, heldChunks, complete) {
  return new Promise((done) => {
    res.writeHead(upstreamRes.statusCode, upstreamRes.statusMessage, filterResponseHeaders(upstreamRes.rawHeaders));
    res.flushHeaders();
    for (const chunk of heldChunks) res.write(chunk);
    if (complete) {
      res.end(() => done());
      return;
    }
    pipeline(upstreamRes, res, () => done());
  });
}

// Media type of a Content-Type header: lower case, without parameters.
function mediaTypeOf(contentType) {
  return String(contentType ?? '').split(';')[0].trim().toLowerCase();
}

// A zlib header (CMF 0x78, FLG 0x9c: default window and level). A deflate body without one is raw deflate.
const ZLIB_HEADER = Buffer.from([0x78, 0x9c]);

// Puts ZLIB_HEADER in front of a raw deflate body, so createInflate reads it. Providers send Content-Encoding: deflate with
// or without the zlib wrapper, as decodeBody accepts both; the first two bytes tell them apart. A zlib stream starts with a
// CMF whose low nibble is 8, and its first two bytes are a multiple of 31 as a pair.
function zlibHeaderIfMissing() {
  let head = Buffer.alloc(0);
  let decided = false;
  return new Transform({
    transform(chunk, _encoding, callback) {
      if (decided) {
        callback(null, chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      if (head.length < 2) {
        callback();
        return;
      }
      decided = true;
      const zlibWrapped = (head[0] & 0x0f) === 8 && ((head[0] << 8) | head[1]) % 31 === 0;
      const out = zlibWrapped ? head : Buffer.concat([ZLIB_HEADER, head]);
      head = null;
      callback(null, out);
    },
  });
}

// The decoding streams of a Content-Encoding (gzip, x-gzip, deflate, br), in the order the bytes pass them; null for any other encoding.
function streamDecoders(contentEncoding) {
  const decoders = [];
  for (const encoding of connectionTokens(contentEncoding).filter((e) => e !== 'identity').reverse()) {
    if (encoding === 'gzip' || encoding === 'x-gzip') decoders.push(zlib.createGunzip());
    // A raw deflate body ends without the zlib check value: Z_SYNC_FLUSH ends it cleanly once its output is out, as in decodeBody.
    else if (encoding === 'deflate') decoders.push(zlibHeaderIfMissing(), zlib.createInflate({ finishFlush: zlib.constants.Z_SYNC_FLUSH }));
    else if (encoding === 'br') decoders.push(zlib.createBrotliDecompress());
    else return null;
  }
  return decoders;
}

// Answers a success of a routed request. The model the provider named is replaced by the virtual id the client asked for
// (see lib/router.cjs). An event stream is decoded and rewritten as it passes; other answers are read whole, decoded and sent
// again, and an answer whose text cannot be rewritten is sent as it came.
function forwardRouted(res, upstreamRes, virtualModel, maxBytes, idleMs) {
  const statusCode = upstreamRes.statusCode;
  const decoders = mediaTypeOf(upstreamRes.headers['content-type']) === 'text/event-stream'
    ? streamDecoders(upstreamRes.headers['content-encoding'])
    : null;
  if (decoders !== null) {
    return new Promise((done) => {
      // The rewrite changes the byte count and the decoded stream has no encoding, so the provider's Content-Length and
      // Content-Encoding are not forwarded. Once the headers are out, a decoder error closes the response (no 502 is possible).
      res.writeHead(statusCode, upstreamRes.statusMessage, keptHeaders(upstreamRes.rawHeaders));
      res.flushHeaders();
      pipeline(upstreamRes, ...decoders, new routerLib.FirstEventRewriter(virtualModel), res, () => done());
    });
  }
  return collectBody(upstreamRes, maxBytes, idleMs).then((buffer) => {
    if (buffer === null) {
      sendJson(res, 502, errorBody('upstream answer is too large or broke off'));
      return;
    }
    const decoded = decodeBody(buffer, upstreamRes.headers['content-encoding']);
    const rewritten = decoded === null ? null : routerLib.rewriteJsonModel(decoded, virtualModel);
    if (rewritten === null) {
      res.writeHead(statusCode, upstreamRes.statusMessage, filterResponseHeaders(upstreamRes.rawHeaders));
      res.end(buffer);
      return;
    }
    const out = Buffer.from(rewritten, 'utf8');
    res.writeHead(statusCode, upstreamRes.statusMessage, [...keptHeaders(upstreamRes.rawHeaders), 'content-length', String(out.length)]);
    res.end(out);
  });
}

// auth: { key } for a single key source, or { pool, env } for the account pool (opts.pool).
function startServer(opts, auth, clientToken, onReady) {
  const { stateDir } = opts;
  const { key = null, pool = null, env = {}, fallback = null } = auth;
  // A Kiro model of the profile, of its fallback profile (the pool's fallback route) or of a mixture-of-agents reference carries the Kiro CLI identity.
  const kiroModels = (models) => !!models && Object.values(models).some((entry) => entry && entry.wireApi === 'kiro');
  const kiroReference = [...opts.moaTargets.values()].some((target) => kiroModels(target.models));
  if (kiroModels(opts.profile?.models) || kiroModels(opts.fallbackProfile?.models) || kiroReference) noteKiroFirstUse(stateDir);
  const perAccount = pool ? opts.profile.accountPool.maxConcurrencyPerAccount : null;
  const limit = perAccount ?? opts.maxConcurrency;
  // Every text the log may print is redacted against the keys of the pools in use and the client token.
  const secretsOf = () => (pool ? [...pool.secrets, ...(fallback ? fallback.pool.secrets : [])] : [key, clientToken]);
  const logger = createLogger(stateDir, opts.logMaxBytes, secretsOf);
  // The router of the profile (router.enabled): answers the model of a virtual model request, see lib/router.cjs.
  const router = opts.routerModule ? routerLib.createRouter({
    stateDir, mod: opts.routerModule, virtualModels: opts.profile.router.virtualModels, timeoutMs: opts.profile.router.timeoutMs,
    models: opts.profile.models, logger,
  }) : null;
  // Pool: all accounts share one global limit (per-account limit times the accounts) and each account has its own limit.
  const gate = createGate(pool ? () => perAccount * Math.max(1, pool.accountCount()) : opts.maxConcurrency);
  // One gate per account of a pool, `limitPerAccount` requests at a time.
  const accountGateOf = (limitPerAccount) => {
    const gates = new Map();
    return (id) => {
      let accountGate = gates.get(id);
      if (!accountGate) {
        accountGate = createGate(limitPerAccount);
        gates.set(id, accountGate);
      }
      return accountGate;
    };
  };
  // The routes a pool request can take: the profile's own pool and, when set, the fallback profile's pool with its upstream.
  const mainRoute = pool ? { pool, gateOf: accountGateOf(perAccount), upstream: opts.upstream, env } : null;
  const fallbackRoute = fallback ? {
    pool: fallback.pool,
    gateOf: accountGateOf(fallback.profile.accountPool.maxConcurrencyPerAccount),
    upstream: fallback.upstream,
    env: fallback.env,
    models: routeModels(fallback.profile, opts.profile.router.visionModel || fallback.profile.router.visionModel),
    name: fallback.profile.name,
    extraHeaders: fallback.profile.extraHeaders,
    extraBody: fallback.profile.extraBody,
    sessionAffinityHeader: fallback.profile.sessionAffinityHeader,
    profile: fallback.profile,
  } : null;
  // Sessions whose requests currently go to the fallback profile: the journal gets one row when a session starts going there.
  const onFallback = new Set();
  // The outage breaker of the gateway (see outageWatch). `outageOpen` is the state last logged.
  const OUTAGE = { threshold: 3, openMs: 60_000 };
  const outage = createOutageBreaker(OUTAGE);
  let outageOpen = false;
  if (pool) pool.setLog((line) => logger.line(line));
  const counters = { total_requests: 0, retry_attempts: 0, retry_successes: 0, rate_limit_429: 0, rotations: 0, routes: 0, moa_reference_calls: 0, moa_degraded: 0 };
  const startedAt = new Date();
  let port = 0;
  let inflight = 0;
  let stopping = false;
  let idleTimer = null;
  let idleWaiter = null;

  const snapshot = () => ({
    ts: new Date().toISOString(),
    started_at: startedAt.toISOString(),
    limit,
    total_requests: counters.total_requests,
    active: gate.active,
    retry_attempts: counters.retry_attempts,
    retry_successes: counters.retry_successes,
    rate_limit_429: counters.rate_limit_429,
    rotations: counters.rotations,
    routes: counters.routes,
    moa_reference_calls: counters.moa_reference_calls,
    moa_degraded: counters.moa_degraded,
  });
  const writeCounters = () => {
    try {
      writeAtomic(join(stateDir, 'counters.json'), `${JSON.stringify(snapshot())}\n`);
    } catch (error) {
      logger.line(`counters write failed: ${error.code ?? 'error'}`);
    }
  };
  const healthDocument = () => ({
    status: 'ok',
    port,
    upstream: opts.upstream.target,
    settings: settingsOf(opts),
    limit,
    active: gate.active,
    queued: gate.queued,
    total_requests: counters.total_requests,
    uptime_sec: Math.floor((Date.now() - startedAt.getTime()) / 1000),
    retry_attempts: counters.retry_attempts,
    retry_successes: counters.retry_successes,
    rate_limit_429: counters.rate_limit_429,
    rotations: counters.rotations,
    routes: counters.routes,
  });

  function clearIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  function armIdle() {
    if (!opts.idleTimeoutSeconds || stopping) return;
    clearIdle();
    idleTimer = setTimeout(() => {
      if (inflight === 0 && gate.queued === 0) void shutdown('idle');
      else armIdle();
    }, opts.idleTimeoutSeconds * 1000);
  }

  // Tool id tables, one per Claude Code session (header x-claude-code-session-id), kept for MAX_TOOL_SESSIONS sessions.
  const toolSessions = new Map();
  const toolIdsFor = (headers) => {
    const session = String(headers['x-claude-code-session-id'] ?? '');
    let ids = toolSessions.get(session);
    if (ids === undefined) {
      if (toolSessions.size >= MAX_TOOL_SESSIONS) toolSessions.delete(toolSessions.keys().next().value);
      ids = new wire.ToolIds();
      toolSessions.set(session, ids);
    }
    return ids;
  };
  const models = opts.profile ? routeModels(opts.profile) : null;
  const extraBody = opts.profile ? opts.profile.extraBody : {};
  const extraHeaders = opts.profile ? opts.profile.extraHeaders : {};
  // ClawRouter identity headers from the client's agent and session ids; only with quota.adapter clawrouter-usage.
  const routerHeaders = routerHeadersOf(opts.profile);

  // Mixture of agents. A claude-moa-<preset> request asks the reference models (text only, no tools, no system) and gives
  // their answers to the aggregator as one advice block. Only the aggregator's request goes on to the upstream as the client's request.
  // The advice is keyed by session, agent, preset and turn (moa.adviceKeyOf), so no request reads the advice of another conversation.
  const advice = new moa.AdviceCache();

  // The key of a request made outside the pool's retry loop (the model list, mixture-of-agents references): the single key,
  // or the key of the account the pool picks for the session. Null when the pool has no account to pick.
  function keyOutsidePool(req) {
    if (!pool) return key;
    pool.refresh();
    const pick = accountsLib.select(pool.view(), env, { session: accountsLib.sessionName(req.headers['x-claude-code-session-id']), avoid: [], now: Date.now() });
    return pick.ok ? pool.key(pick.account) : null;
  }

  // The image turn of a request (router.visionModel), or null when the request goes on unchanged. The bridge calls profile.baseUrl,
  // so a key of this gateway (its single key, or the key of a pool account) goes there only when the gateway's upstream has the same
  // origin; another origin gets the profile's own key. With a pool, the bridge uses the account the pool picks for the session (a
  // subagent takes an account of its role when one is free). A refusal of that account (401, 402, 429) is a pool rule, and the next
  // account is tried. When the pool has no account left, the bridge is not called and the request goes on unchanged to the pool, which
  // answers it from the fallback profile (that profile prepares its own turn) or locally: no image reaches a model that cannot read it.
  // Throws VisionError as vision.prepareTurn does.
  async function imageTurn(clientBody, req, signal) {
    const prepare = (apiKey) => vision.prepareTurn(clientBody, opts.profile, {
      env, stateDir: opts.stateDir, fallbackTimeoutMs: opts.visionTimeoutMs, apiKey, signal,
    });
    if (new URL(opts.profile.baseUrl).origin !== opts.upstream.url.origin) return prepare(undefined);
    if (!pool) return prepare(key);
    const session = accountsLib.sessionName(req.headers['x-claude-code-session-id']);
    const agent = req.headers['x-claude-code-agent-id'];
    const avoid = [];
    for (;;) {
      pool.refresh();
      const role = accountsLib.agentRole(pool.view(), env, session, agent);
      const byRole = role === null ? null : accountsLib.select(pool.view(), env, { session, role, avoid, now: Date.now() });
      const pick = byRole?.ok ? byRole : accountsLib.select(pool.view(), env, { session, avoid, now: Date.now() });
      if (!pick.ok) {
        // Null goes on unchanged only when the pool has no account for the request either (poolRequest selects the same way). An
        // account the bridge was refused on, and did not bench, could still take it: its images must not reach it unread.
        if (accountsLib.select(pool.view(), env, { session, avoid: [], now: Date.now() }).ok) {
          throw new vision.VisionError(502, 'vision bridge failed: the pool accounts refused the image');
        }
        return null;
      }
      try {
        return await prepare(pool.key(pick.account));
      } catch (error) {
        if (!(error instanceof vision.VisionError) || error.providerStatus === null) throw error;
        benchBridgeAccount(session, pick.account, error.providerStatus);
        avoid.push(pick.account);
      }
    }
  }

  // The pool's rule for a refusal of the bridge call on an account: a rejected key benches it for the auth bench, a billing refusal
  // until the billing bench ends, and a 429 is a throttle refusal (the pool benches after its throttle limit). Other statuses change nothing.
  function benchBridgeAccount(session, account, status) {
    const now = Date.now();
    const current = pool.view();
    if (status === 401) accountsLib.markFailure(current, env, { session, account, reason: ACCOUNT_REASONS.AUTH_REJECTED, resetAt: now + AUTH_REJECTED_BENCH_MS, now });
    else if (status === 402) accountsLib.markFailure(current, env, { session, account, reason: ACCOUNT_REASONS.BILLING, resetAt: now + BILLING_BENCH_MS, now });
    else if (status === 429) accountsLib.refuse(current, env, { session, account, reason: 'throttle', now });
  }

  // One reference call with no retry, under its own deadline (responseHeaderTimeoutMs, counted from the start of the call:
  // connect, upload, answer and body). Returns the answer text, or null with the reason; a failed reference is left out.
  async function askReference(req, body, slot, target, signal) {
    if (target.key === null && !target.keyless) return { model: slot.model, text: null, reason: 'no account key' };
    return moa.boundReferenceCall(opts.responseHeaderTimeoutMs, slot.model, signal, (deadline) => answerOnce(req, body, slot, target, deadline));
  }

  // One attempt at a reference call. The reason of a failed attempt is the attempt's failure: 'timeout', 'transport' or 'aborted'.
  async function answerOnce(req, body, slot, target, signal) {
    // A reference profile that translates its models gets the reference call in its own wire format and reads the answer back.
    let route = null;
    try {
      route = wireRoute(target.models, 'POST', '/v1/messages', Buffer.from(JSON.stringify(body)), new wire.ToolIds());
    } catch (error) {
      if (!(error instanceof wire.WireError)) throw error;
      return { model: slot.model, text: null, reason: 'not translatable' };
    }
    const ctx = { upstream: target.upstream, opts, path: `${target.upstream.basePath}${route ? route.path : '/v1/messages'}`, method: 'POST' };
    const payload = withExtraBody('POST', '/v1/messages', route ? route.body : Buffer.from(JSON.stringify(body)), target.extraBody);
    // A Kiro reference is an AWS JSON call whose answer is read as raw bytes, so it asks for an uncompressed answer (as the main request path does for a translated request).
    // A keyless reference sends no credential, so it gets no service headers (they carry the bearer token).
    const kiroHeaders = route !== null && route.wireApi === 'kiro' && target.key !== null ? { ...kiroWire.serviceHeaders('GenerateAssistantResponse', target.key, { attempt: 1, maxAttempts: 1 }), 'accept-encoding': 'identity' } : {};
    const headers = { ...buildUpstreamHeaders(req.headers, target.upstream.url.host, target.key, payload.length, 'POST'), ...target.extraHeaders, ...kiroHeaders };
    const result = await attemptOnce(ctx, headers, payload, signal);
    if (!result.res) return { model: slot.model, text: null, reason: result.failure ?? 'aborted' };
    const res = result.res;
    const read = await readHeld(res, opts.maxBufferedBodyBytes, opts.responseHeaderTimeoutMs);
    if (!read.complete) {
      res.destroy();
      return { model: slot.model, text: null, reason: 'body not read' };
    }
    if (res.statusCode !== 200) return { model: slot.model, text: null, reason: `status ${res.statusCode}` };
    let text = '';
    try {
      if (route !== null && route.wireApi === 'kiro') {
        // A Kiro answer is a binary AWS event stream: its text is read by kiroWire.aggregate, as on the main path.
        text = moa.textOf(kiroWire.aggregate(Buffer.concat(read.chunks), slot.model, route.ids, (value) => redactText(value, secretsOf())).content);
      } else {
        const json = JSON.parse(decodeBody(Buffer.concat(read.chunks), res.headers['content-encoding'], opts.maxBufferedBodyBytes) ?? '');
        text = moa.textOf((route ? wire.toAnthropicResponse(route.wireApi, json, slot.model, route.ids) : json).content);
      }
    } catch { /* an unreadable answer is left out below */ }
    return text === '' ? { model: slot.model, text: null, reason: 'no text answer' } : { model: slot.model, text };
  }

  // Runs the references of a preset in parallel. Returns the advice block, or null when no reference answered.
  async function referenceAdvice(req, parsed, preset, signal) {
    const calls = preset.reference_models.map((slot) => {
      const target = slot.profile ? opts.moaTargets.get(slot.profile)
        : { upstream: opts.upstream, key: keyOutsidePool(req), keyless: opts.keySources.none, extraHeaders, extraBody, models };
      return askReference(req, moa.referenceBody(parsed, slot, preset), slot, target, signal);
    });
    const outcomes = await Promise.all(calls);
    counters.moa_reference_calls += outcomes.length;
    for (const outcome of outcomes) {
      if (outcome.text === null) logger.line(`moa reference ${outcome.model} left out: ${outcome.reason}`);
    }
    if (outcomes.some((outcome) => outcome.text === null)) counters.moa_degraded++;
    const answers = outcomes.filter((outcome) => outcome.text !== null);
    return answers.length > 0 ? moa.adviceBlock(answers) : null;
  }

  // The preset named by a claude-moa-<preset> model in a request body, or null when the model is not one.
  // A preset request the proxy must refuse (the switch is off, or no enabled preset has that name) carries an error answer.
  function moaRequestPreset(raw) {
    if (raw.indexOf('claude-moa-') === -1) return null;
    let parsed = null;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      return null;
    }
    const name = moa.presetOfModel(parsed && parsed.model);
    if (name === null) return null;
    if (!opts.moaEnabled) return { error: { status: 400, message: 'claude-moa-* models need OMC_MOA=1 on the provider proxy' } };
    const preset = opts.profile && Object.hasOwn(opts.profile.moa.presets, name) ? opts.profile.moa.presets[name] : null;
    if (preset === null || !preset.enabled) return { error: { status: 400, message: `no enabled mixture-of-agents preset named ${name}` } };
    return { parsed, name, preset };
  }

  // One shared reference run for an advice cache entry. The controller belongs to the run, not to a single
  // client: waiter signals subscribe independently, and the run aborts only when every waiter is gone.
  function startReferenceRun(entry, req, parsed, preset) {
    const run = {
      generation: entry.generation + 1,
      controller: new AbortController(),
      waiters: new Set(),
      aborted: false,
      settled: false,
      advice: null,
    };
    entry.generation = run.generation;
    entry.latestRun = run;
    run.promise = referenceAdvice(req, parsed, preset, run.controller.signal).then(
      (advice) => {
        run.settled = true;
        run.advice = advice;
        if (!run.aborted) {
          entry.hasCompletedRun = true;
          if (run.generation > entry.blockGeneration) {
            entry.block = advice;
            entry.blockGeneration = run.generation;
          }
        }
        return advice;
      },
      (error) => {
        run.settled = true;
        throw error;
      },
    );
    run.promise.catch(() => {});
    return run;
  }

  function subscribeToRun(run, signal) {
    if (!run || run.aborted) return Promise.resolve(null);
    if (run.settled) return Promise.resolve(run.advice);
    return new Promise((resolve) => {
      const waiter = {};
      const finish = (value) => {
        if (!run.waiters.delete(waiter)) return;
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => {
        if (!run.waiters.delete(waiter)) return;
        if (run.waiters.size === 0 && !run.settled) {
          run.aborted = true;
          run.controller.abort();
        }
        resolve(null);
      };
      run.waiters.add(waiter);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      run.promise.then(
        (value) => finish(value),
        () => finish(null),
      );
    });
  }

  // The body to send for a claude-moa-<preset> request: the aggregator's body, or an error answer for the client.
  // Requests for other models return null and go on unchanged.
  async function prepareMoa(req, raw, signal) {
    const found = moaRequestPreset(raw);
    if (found === null) return null;
    if (found.error) return found.error;
    const { parsed, name, preset } = found;
    const malformed = moa.malformedRequest(parsed);
    if (malformed !== null) return { status: 400, message: malformed };
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const session = accountsLib.sessionName(req.headers['x-claude-code-session-id']);
    const key = moa.adviceKeyOf({
      preset: name,
      session,
      agent: req.headers['x-claude-code-agent-id'] || null,
      messages,
    });
    const cached = key === null ? undefined : advice.get(key);
    const entry = cached ?? {
      count: 0,
      block: null,
      blockGeneration: 0,
      generation: 0,
      latestRun: null,
      hasCompletedRun: false,
    };
    if (key !== null && cached === undefined) advice.set(key, entry);
    entry.count++;
    const runReferences = key !== null || (session === null && moa.hasUserTurn(messages));
    let block = entry.block;
    let scheduled = runReferences && moa.runsReferences(preset.fanout, entry.count, messages);
    // An aborted shared run (every waiter gone) is not completed advice: let the next eligible request retry.
    if (
      !scheduled
      && runReferences
      && !entry.hasCompletedRun
      && entry.latestRun?.aborted
      && moa.runsReferences(preset.fanout, 1, messages)
    ) {
      scheduled = true;
    }
    if (scheduled) {
      const run = startReferenceRun(entry, req, parsed, preset);
      block = await subscribeToRun(run, signal);
    } else if (key !== null) {
      const run = entry.latestRun;
      if (run && !run.aborted && !run.settled) block = await subscribeToRun(run, signal);
    }
    return { body: Buffer.from(JSON.stringify(moa.aggregatorBody(parsed, preset, block))) };
  }

  // The body to send for a claude-moa-<preset> count_tokens request: the aggregator model, without reference calls.
  function prepareMoaCountTokens(raw) {
    const found = moaRequestPreset(raw);
    if (found === null) return null;
    if (found.error) return found.error;
    return { body: Buffer.from(JSON.stringify({ ...found.parsed, model: found.preset.aggregator.model })) };
  }

  // The model list document of the upstream, or null when the upstream fails, so the presets are still offered.
  async function upstreamModelList(ctx, headers, signal) {
    const result = await attemptOnce(ctx, headers, Buffer.alloc(0), signal);
    if (!result.res) return null;
    const read = await readHeld(result.res, opts.maxBufferedBodyBytes, opts.responseHeaderTimeoutMs);
    if (result.res.statusCode !== 200 || !read.complete) {
      result.res.destroy();
      return null;
    }
    try {
      const json = JSON.parse(decodeBody(Buffer.concat(read.chunks), result.res.headers['content-encoding'], opts.maxBufferedBodyBytes) ?? '');
      return json !== null && typeof json === 'object' && !Array.isArray(json) && Array.isArray(json.data) ? json : null;
    } catch {
      return null;
    }
  }

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);

  async function handle(req, res) {
    const started = Date.now();
    const requestPath = (req.url ?? '/').split('?')[0].replace(/[\u0000-\u001f]/g, '?');

    if (stopping) {
      sendJson(res, 503, errorBody('proxy is stopping'), { connection: 'close' });
      return;
    }
    if (opts.hostCheck && !allowedHosts().has(String(req.headers.host ?? '').toLowerCase())) {
      sendJson(res, 403, errorBody('host not allowed'));
      return;
    }
    if (req.method === 'GET' && requestPath === '/health') {
      sendJson(res, 200, healthDocument());
      return;
    }
    if (clientToken && !presentedTokens(req.headers).some((token) => sameToken(token, clientToken))) {
      sendJson(res, 401, errorBody('client token required'));
      return;
    }

    inflight++;
    clearIdle();
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    req.on('error', () => abort.abort());
    let release = null;
    let status = '-';
    let attempts = 0;
    let waitedMs = 0;
    try {
      try {
        release = await gate.acquire(abort.signal);
      } catch {
        return;
      }
      waitedMs = Date.now() - started;
      counters.total_requests++;

      const body = await readBody(req, opts.maxBufferedBodyBytes, abort.signal);
      if (body.aborted) return;
      if (body.tooLarge) {
        status = 413;
        sendJson(res, 413, errorBody('request body too large for replay'), { connection: 'close' });
        return;
      }

      const target = (() => {
        let raw = req.url ?? '/';
        if (!raw.startsWith('/')) {
          try {
            const parsed = new URL(raw);
            raw = parsed.pathname + parsed.search;
          } catch {
            raw = '/';
          }
        }
        return raw.replace(/^\/+/, '/');
      })();
      // Per-request context: the path and method must travel with this request alone, because a
      // retry resumes after a sleep while other requests run through the same handler.
      const pathOnly = target.split('?')[0];
      // The fallback route sends requests to its tiers and to its vision agent only (vision.prepareTurn); other extra models never get one.
      const fallbackAgents = fallbackRoute ? Object.fromEntries(Object.entries(fallbackRoute.models.extra).filter(([, entry]) => entry.vision === true && entry.agent === true)) : {};
      if (pathOnly === '/v1/messages/count_tokens' && (wire.usesTranslation(models) || wire.usesTranslation({ ...fallbackRoute?.models, extra: fallbackAgents }))) {
        status = 404;
        sendJson(res, 404, { type: 'error', error: { type: 'not_found_error', message: 'count_tokens is not available through this provider' } });
        return;
      }
      const sessionId = String(req.headers['x-claude-code-session-id'] ?? '');
      const session = accountsLib.sessionName(req.headers['x-claude-code-session-id']);
      const baseCtx = {
        upstream: opts.upstream, opts, path: opts.upstream.basePath + target, method: req.method, target,
        sessionAffinityHeader: opts.profile ? opts.profile.sessionAffinityHeader : null, sessionId, extraHeaders, routerHeaders,
      };
      if (opts.moaEnabled && opts.profile && req.method === 'GET' && requestPath === '/v1/models') {
        const outside = keyOutsidePool(req);
        // Rebuilding the list with the presets needs the full document; a conditional request could return 304 and lose
        // every upstream model. Fetch an unconditional list and return it as 200.
        const listHeaders = { ...req.headers };
        for (const name of ['if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since', 'if-range']) {
          delete listHeaders[name];
        }
        const upstream = outside === null && !opts.keySources.none ? null : await upstreamModelList(baseCtx, { ...buildUpstreamHeaders(listHeaders, opts.upstream.url.host, outside, 0, req.method), ...extraHeaders }, abort.signal);
        status = 200;
        const presets = moa.presetModels(opts.profile);
        sendJson(res, 200, upstream === null ? { data: presets } : { ...upstream, data: [...upstream.data, ...presets] });
        return;
      }
      let upstreamBody = body.body;
      if (req.method === 'POST' && requestPath === '/v1/messages') {
        const prepared = await prepareMoa(req, body.body, abort.signal);
        if (prepared && prepared.status) {
          status = prepared.status;
          sendJson(res, prepared.status, errorBody(prepared.message));
          return;
        }
        if (prepared) upstreamBody = prepared.body;
      }
      if (req.method === 'POST' && requestPath === '/v1/messages/count_tokens') {
        const prepared = prepareMoaCountTokens(body.body);
        if (prepared && prepared.status) {
          status = prepared.status;
          sendJson(res, prepared.status, errorBody(prepared.message));
          return;
        }
        if (prepared) upstreamBody = prepared.body;
      }
      // A mixture-of-agents request is rewritten first (the aggregator model plus the advice), then the router goes: the model it names
      // decides the account route and the wire translation below.
      let clientBody = upstreamBody;
      let virtualModel = null;
      if (router) {
        let routed = null;
        try {
          routed = await router.route(upstreamBody, {
            method: req.method, pathOnly, session: req.headers['x-claude-code-session-id'], agentId: req.headers['x-claude-code-agent-id'],
          });
        } catch (error) {
          logger.line(`route refused: ${error.code ?? 'error'}`);
          status = 502;
          sendJson(res, 502, wireErrorBody(502, 'the request could not be routed'));
          return;
        }
        if (routed) {
          clientBody = routed.body;
          virtualModel = routed.from;
          counters.routes++;
        }
      }
      // The body before the image handling: a fallback request prepares its own turn from it.
      const preVision = clientBody;
      // Image turns (router.visionModel or OMC_PROVIDER_VISION=1): the turn goes to the vision model, see lib/vision.cjs.
      // The bridge calls the provider with the key of the account this session uses (imageTurn), not the first account's.
      if (opts.profile && opts.profile.router.visionModel) {
        let turn = null;
        try {
          turn = await imageTurn(clientBody, req, abort.signal);
        } catch (error) {
          if (!(error instanceof vision.VisionError)) throw error;
          logger.line(`vision refused: status=${error.status}`);
          status = error.status;
          sendJson(res, error.status, wireErrorBody(error.status, error.message));
          return;
        }
        if (turn !== null) {
          clientBody = turn.body;
          if (virtualModel === null) virtualModel = turn.virtualModel;
        }
      }
      // The client went away while the images were described: nothing is sent on.
      if (abort.signal.aborted) return;
      let route = null;
      try {
        route = wireRoute(models, req.method, pathOnly, clientBody, toolIdsFor(req.headers));
      } catch (error) {
        if (!(error instanceof wire.WireError)) throw error;
        status = error.status;
        sendJson(res, error.status, wireErrorBody(error.status, error.message));
        return;
      }
      if (route && virtualModel !== null) route.model = virtualModel;
      const payload = withExtraBody(req.method, pathOnly, route ? route.body : clientBody, extraBody);
      const ctx = route ? { ...baseCtx, path: opts.upstream.basePath + route.path } : baseCtx;
      if (pool) {
        const outcome = await poolRequest({
          req, res, body: payload, source: preVision, xlate: route, route: mainRoute, ctx, abort, session,
          agent: req.headers['x-claude-code-agent-id'], virtualModel,
        });
        status = outcome.status;
        attempts = outcome.attempts;
        return;
      }
      const headers = { ...buildUpstreamHeaders(req.headers, opts.upstream.url.host, key, payload.length, req.method), ...extraHeaders, ...routerHeaders(req.headers) };
      // A translated or routed answer is read and rewritten here, so the provider is asked for an uncompressed answer.
      if (route || virtualModel !== null) headers['accept-encoding'] = 'identity';

      let retries = 0;
      let wasRetried = false;
      for (;;) {
        attempts++;
        // A Kiro attempt carries its own service headers, numbered like the Kiro CLI numbers its retries.
        const attemptHeaders = route && route.wireApi === 'kiro'
          ? { ...headers, ...kiroWire.serviceHeaders('GenerateAssistantResponse', key, { attempt: attempts, maxAttempts: Math.max(attempts, opts.retryMaxAttempts + 1) }) }
          : headers;
        const result = await attemptOnce(ctx, attemptHeaders, payload, abort.signal);
        if (result.aborted) return;

        let held = null;
        let heldStatus = 0;
        let timedOut = false;
        if (result.res) {
          const real = result.res;
          // A Kiro answer can carry its failure in its first frame, behind a 200: that failure is answered with its own status.
          const kiroCheck = route && route.wireApi === 'kiro' && real.statusCode < 300 ? await kiroAnswer(real, opts.responseHeaderTimeoutMs) : null;
          const failure = kiroCheck ? kiroCheck.failure : null;
          // A permanent failure (an unknown Kiro exception type) is answered once: the retry loop has no bound by default.
          if (failure && (failure.permanent === true || !retryableStatus(failure.status))) {
            status = failure.status;
            sendTranslatedError(res, kiroFailureResponse(real, failure), kiroWire.exceptionBody(failure), secretsOf());
            return;
          }
          const upstreamRes = kiroCheck ? kiroCheck.upstreamRes : real;
          const code = upstreamRes.statusCode;
          if (opts.recordHeadersFile && req.method === 'POST' && requestPath === '/v1/messages') {
            recordAnswer(opts.recordHeadersFile, secretsOf(), logger, req.headers, code, upstreamRes.headers);
          }
          if (code !== 429 && !(code >= 500 && code <= 599)) {
            status = code;
            if (wasRetried) counters.retry_successes++;
            if (route) await answerTranslated(res, upstreamRes, route, opts, secretsOf());
            else if (virtualModel !== null) await forwardRouted(res, upstreamRes, virtualModel, opts.maxBufferedBodyBytes, opts.responseHeaderTimeoutMs);
            else await forward(res, upstreamRes, [], false);
            return;
          }
          heldStatus = code;
          const read = failure
            ? { chunks: [kiroWire.exceptionBody(failure)], complete: true }
            : await readHeld(upstreamRes, route ? opts.maxBufferedBodyBytes : opts.heldBodyCapBytes, opts.responseHeaderTimeoutMs);
          if (abort.signal.aborted) {
            upstreamRes.destroy();
            return;
          }
          if (read.broken) {
            upstreamRes.destroy();
            heldStatus = read.timeout ? 504 : 502;
            timedOut = Boolean(read.timeout);
          } else {
            held = { upstreamRes, ...read };
          }
        } else {
          heldStatus = result.failure === 'timeout' ? 504 : 502;
          timedOut = result.failure === 'timeout';
        }

        if (heldStatus === 429) counters.rate_limit_429++;
        const heldBuffer = held ? Buffer.concat(held.chunks) : Buffer.alloc(0);
        if (held) {
          const decoded = decodeBody(heldBuffer, held.upstreamRes.headers['content-encoding']);
          const preview = decoded === null ? '[undecodable body]' : Buffer.from(decoded, 'utf8').subarray(0, LOG_BODY_BYTES).toString('utf8');
          logger.line(`held status=${heldStatus} attempt=${attempts} body=${JSON.stringify(preview)}`);
        } else {
          logger.line(`held status=${heldStatus} attempt=${attempts} transport failure`);
        }

        const permanent = result.failure === 'invalid' || (held && isPermanentFailure(heldBuffer, held.upstreamRes.headers['content-encoding'], opts.patterns));
        const exhausted = opts.retryMaxAttempts !== 0 && retries >= opts.retryMaxAttempts;
        if (permanent || exhausted) {
          status = heldStatus;
          if (held && route) sendTranslatedError(res, held.upstreamRes, heldBuffer, secretsOf());
          else if (held) await forward(res, held.upstreamRes, held.chunks, held.complete);
          else sendJson(res, heldStatus, errorBody(timedOut ? 'upstream timed out' : 'upstream unavailable'));
          return;
        }

        if (held) held.upstreamRes.destroy();
        counters.retry_attempts++;
        let delay = held ? retryAfterDelayMs(held.upstreamRes.headers['retry-after'], opts.retryAfterCapMs) : null;
        if (delay === null) {
          delay = backoffDelayMs(retries, opts.retryBaseDelayMs, opts.retryMaxDelayMs);
          if (opts.retryJitterMs > 0) delay += Math.floor(Math.random() * opts.retryJitterMs);
        }
        retries++;
        wasRetried = true;
        if (delay > 0 && !(await sleep(delay, abort.signal))) return;
        if (abort.signal.aborted) return;
      }
    } catch (error) {
      logger.line(`request error: ${error && error.code ? error.code : 'internal'}`);
      if (!res.headersSent) sendJson(res, 502, errorBody('internal proxy error'));
      else res.destroy();
    } finally {
      if (release) release();
      inflight--;
      logger.line(`${req.method} ${requestPath} wait=${waitedMs}ms total=${Date.now() - started}ms status=${status} attempts=${attempts}`);
      if (release) writeCounters();
      if (inflight === 0) {
        if (idleWaiter) idleWaiter();
        armIdle();
      }
    }
  }

  const jittered = (n) => {
    const delay = backoffDelayMs(n, opts.retryBaseDelayMs, opts.retryMaxDelayMs);
    return opts.retryJitterMs > 0 ? delay + Math.floor(Math.random() * opts.retryJitterMs) : delay;
  };

  // One request to the provider with the key of `account`. Answers 2xx and 3xx are forwarded here, while the account slot
  // is held. Every other answer is read up to heldBodyCapBytes and classified (responseClass); the caller decides.
  async function oneAttempt({ req, res, body, xlate, ctx, abort, key, account, session, pool, env, virtualModel = null, watch = null }) {
    const { opts: options } = ctx;
    const kiroHeaders = xlate && xlate.wireApi === 'kiro' ? kiroWire.serviceHeaders('GenerateAssistantResponse', key, { attempt: 1, maxAttempts: 1 }) : {};
    const headers = { ...buildUpstreamHeaders(req.headers, ctx.upstream.url.host, key, body.length, req.method), ...ctx.extraHeaders, ...kiroHeaders, ...ctx.routerHeaders(req.headers) };
    // A translated or routed answer is read and rewritten here, so the provider is asked for an uncompressed answer.
    if (xlate || virtualModel !== null) headers['accept-encoding'] = 'identity';
    const result = await attemptOnce(ctx, headers, body, abort.signal);
    if (result.aborted) return { kind: 'aborted' };
    if (!result.res) {
      const timedOut = result.failure === 'timeout';
      logger.line(`held status=${timedOut ? 504 : 502} account=${account} transport failure`);
      return { kind: 'infra', status: timedOut ? 504 : 502, held: null, timedOut, invalid: result.failure === 'invalid' };
    }
    const real = result.res;
    const kiroCheck = xlate && xlate.wireApi === 'kiro' && real.statusCode < 300 ? await kiroAnswer(real, options.responseHeaderTimeoutMs) : null;
    const failure = kiroCheck ? kiroCheck.failure : null;
    const upstreamRes = kiroCheck ? kiroCheck.upstreamRes : real;
    const code = upstreamRes.statusCode;
    // The pool path records its answers too, so the probe probe-agent-id.cjs can read them from a pool gateway.
    if (options.recordHeadersFile && req.method === 'POST' && ctx.target.split('?')[0] === '/v1/messages') {
      recordAnswer(options.recordHeadersFile, secretsOf(), logger, req.headers, code, upstreamRes.headers);
    }
    if (code >= 200 && code < 400) {
      // The provider answered: the verdict is known now, before the answer streams to the client (the stream may take long).
      if (watch !== null) reportOutage(watch, 'ok');
      const usage = accountsLib.usageFromHeaders(upstreamRes.headers);
      accountsLib.markSuccess(pool.view(), env, { session, account, usedPercent: usage.usedPercent, resetAt: usage.resetAt, now: Date.now() });
      if (xlate) await answerTranslated(res, upstreamRes, xlate, options, secretsOf());
      else if (virtualModel !== null) await forwardRouted(res, upstreamRes, virtualModel, options.maxBufferedBodyBytes, options.responseHeaderTimeoutMs);
      else await forward(res, upstreamRes, [], false);
      return { kind: 'success', status: code };
    }
    if (code === 429) counters.rate_limit_429 += 1;
    const read = failure
      ? { chunks: [kiroWire.exceptionBody(failure)], complete: true }
      : await readHeld(upstreamRes, xlate ? options.maxBufferedBodyBytes : options.heldBodyCapBytes, options.responseHeaderTimeoutMs);
    if (abort.signal.aborted) {
      upstreamRes.destroy();
      return { kind: 'aborted' };
    }
    if (read.broken) {
      upstreamRes.destroy();
      return { kind: 'infra', status: read.timeout ? 504 : 502, held: null, timedOut: Boolean(read.timeout) };
    }
    const held = { upstreamRes, chunks: read.chunks, complete: read.complete };
    const decoded = decodeBody(Buffer.concat(read.chunks), upstreamRes.headers['content-encoding']);
    const text = decoded ?? '';
    const view = pool.view();
    const cls = responseClass({
      status: code, headers: upstreamRes.headers, body: text, bodyHits: accountsLib.bodyPatternHits(view, env, account), now: Date.now(),
    }, view);
    const preview = decoded === null ? '[undecodable body]' : Buffer.from(text, 'utf8').subarray(0, LOG_BODY_BYTES).toString('utf8');
    logger.line(`held status=${code} account=${account} class=${cls.class}${cls.reason ? ` reason=${cls.reason}` : ''} body=${JSON.stringify(preview)}`);
    const answer = {
      status: code,
      held,
      text,
      kept: keptHeaders(upstreamRes.rawHeaders),
      retryAfterMs: retryAfterDelayMs(upstreamRes.headers['retry-after'], options.retryAfterCapMs),
    };
    if (cls.class === FAILURE_CLASSES.AUTH) return { ...answer, kind: 'auth' };
    if (cls.class === FAILURE_CLASSES.QUOTA) return { ...answer, kind: 'quota', cls };
    if (cls.class === FAILURE_CLASSES.THROTTLE) return { ...answer, kind: 'throttle' };
    if (cls.class === FAILURE_CLASSES.INFRA) return { ...answer, kind: 'infra', timedOut: false };
    if (cls.reason === ACCOUNT_REASONS.FORBIDDEN) return { ...answer, kind: 'forbidden' };
    return { ...answer, kind: 'other' };
  }

  // Sends a held answer (or the proxy's own error when the provider gave none) to the client. A translated route sends the held
  // answer in the Anthropic error envelope.
  async function forwardAnswer(res, answer, xlate) {
    if (answer.held && xlate) {
      sendTranslatedError(res, answer.held.upstreamRes, Buffer.concat(answer.held.chunks), secretsOf());
    } else if (answer.held) {
      await forward(res, answer.held.upstreamRes, answer.held.chunks, answer.held.complete);
    } else {
      sendJson(res, answer.status, errorBody(answer.timedOut ? 'upstream timed out' : 'upstream unavailable'));
    }
  }

  // No free account: the last quota answer of the account whose bench ends first (the pinned account for a strict pin), with
  // retry-after counted from now. Without a kept answer a plain rate_limit_error. No provider request is made. Returns the
  // status sent. `xlate` is the translation of the request, null when it goes to the provider unchanged.
  function answerExhausted(res, pick, pool, env, xlate) {
    const seconds = retryAfterSecondsUntil(pick.resetAt, Date.now());
    const record = pick.account ? accountsLib.lastQuota(pool.view(), env, pick.account) : null;
    if (!record) {
      const message = pick.reason === 'pinned_exhausted'
        ? `the session is pinned to ${pick.account}, which is rate limited; remove the pin with the accounts command (auto)`
        : 'every account is rate limited';
      const text = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message } });
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(seconds), 'content-length': Buffer.byteLength(text) });
      res.end(text);
      return 429;
    }
    if (xlate) {
      // The kept answer is the provider's own; a translated request gets it in the Anthropic error envelope.
      const failure = wire.classifyUpstreamError(record.status, record.body, (text) => redactText(text, secretsOf()));
      sendJson(res, failure.status, { type: 'error', error: failure.error }, { 'retry-after': String(seconds) });
      return failure.status;
    }
    const headers = [];
    for (let i = 0; i < record.headers.length; i += 2) {
      const name = record.headers[i].toLowerCase();
      if (name !== 'retry-after' && name !== 'content-length') headers.push(record.headers[i], record.headers[i + 1]);
    }
    headers.push('retry-after', String(seconds), 'content-length', String(Buffer.byteLength(record.body)));
    res.writeHead(record.status, headers);
    res.end(record.body);
    return record.status;
  }

  // The fallback request of an exhausted pool: the model is mapped to the fallback profile's, the body is translated when that model
  // translates, and the request goes to the fallback upstream. `source` is the client's body before the translation and before any
  // profile extraBody was merged, so the fallback profile adds only its own fields. Null when the fallback cannot take it.
  // `source` is the client's body before the image handling of the main profile. When the main profile handles images, the turn is
  // prepared again for the fallback profile (its own vision models, the key of its own account for the session), so no image bytes
  // reach a fallback model that does not read them. A turn the fallback cannot serve gives null: the request is answered locally.
  async function toFallback(pool, source, ctx, session, req, virtualModel, signal) {
    if (!fallbackRoute) return null;
    const doc = parseBody(source);
    if (doc === null || typeof doc.model !== 'string') return null;
    const model = mapModel(pool.view(), fallbackRoute.pool.view(), doc.model);
    if (model === null || hasThinkingBlock(doc)) return null;
    const rewritten = replaceModel(source, model);
    if (rewritten === null) return null;
    let turnBody = rewritten;
    if (opts.profile && opts.profile.router.visionModel) {
      fallbackRoute.pool.refresh();
      const pick = accountsLib.select(fallbackRoute.pool.view(), fallbackRoute.env, { session, avoid: [], now: Date.now() });
      // The key goes only to the origin of the fallback upstream; another origin gets the fallback profile's own key.
      const sameOrigin = new URL(fallbackRoute.profile.baseUrl).origin === fallbackRoute.upstream.url.origin;
      const bridgeKey = !sameOrigin ? undefined : pick.ok ? fallbackRoute.pool.key(pick.account) : null;
      let turn = null;
      try {
        turn = await vision.prepareTurn(rewritten, fallbackRoute.profile, {
          env: fallbackRoute.env, stateDir: opts.stateDir, fallbackTimeoutMs: opts.visionTimeoutMs,
          apiKey: bridgeKey, signal,
        });
      } catch (error) {
        if (!(error instanceof vision.VisionError)) throw error;
        logger.line(`fallback vision refused: status=${error.status}`);
        return null;
      }
      if (turn === null && signal.aborted) return null;
      if (turn !== null) turnBody = turn.body;
    }
    let translated = null;
    try {
      translated = wireRoute(fallbackRoute.models, req.method, ctx.target.split('?')[0], turnBody, toolIdsFor(req.headers));
    } catch (error) {
      if (!(error instanceof wire.WireError)) throw error;
      return null;
    }
    // As on the main route, the translated answer names the virtual id the client asked for, not the fallback model.
    if (translated && virtualModel !== null) translated.model = virtualModel;
    // The journal row and the log line are written by commit, which the caller runs right before the request goes there.
    const commit = () => {
      const sessionKey = session ?? '';
      if (onFallback.has(sessionKey)) return;
      onFallback.add(sessionKey);
      // The journal row is an audit record: a failure to write it is logged and the request goes on.
      try {
        accountsLib.recordFallback(pool.view(), env, { session, now: Date.now() });
      } catch (error) {
        logger.line(`fallback journal row not written: ${error.code ?? 'error'}`);
      }
      logger.line(`requests go to the fallback profile ${fallbackRoute.name}`);
    };
    return {
      route: fallbackRoute,
      xlate: translated,
      ctx: {
        ...ctx, upstream: fallbackRoute.upstream, path: fallbackRoute.upstream.basePath + (translated ? translated.path : ctx.target),
        sessionAffinityHeader: fallbackRoute.sessionAffinityHeader, extraHeaders: fallbackRoute.extraHeaders,
        routerHeaders: routerHeadersOf(fallbackRoute.profile),
      },
      body: withExtraBody(req.method, ctx.target.split('?')[0], translated ? translated.body : turnBody, fallbackRoute.extraBody),
      commit,
    };
  }

  // The outage breaker takes part in a POST /v1/messages on the main route only, while the running fallback profile takes outages
  // (accountPool.fallbackOnOutage, read from the pool after its refresh) and the session is not strictly pinned. Null otherwise.
  // `probe` is true while this request holds the breaker's probe; its first report uses the probe up.
  function outageWatch(route, req, ctx, session) {
    if (route !== mainRoute || fallbackRoute === null || req.method !== 'POST' || ctx.target.split('?')[0] !== '/v1/messages') return null;
    route.pool.refresh();
    const view = route.pool.view();
    if (view.accountPool.fallbackOnOutage !== true || view.accountPool.fallbackProfile !== fallbackRoute.name) return null;
    if (accountsLib.isStrictPinned(view, route.env, session)) return null;
    return { probe: false, reported: false };
  }

  // Whether the fallback pool has an account for this session now: the same choice poolAttempts makes on that route. A request goes
  // there only when this is true, so the fallback never answers with its own rate-limit answer.
  function fallbackTakes(session) {
    fallbackRoute.pool.refresh();
    return accountsLib.select(fallbackRoute.pool.view(), fallbackRoute.env, { session, avoid: [], now: Date.now() }).ok;
  }

  // Reports the verdict of a watched request to the breaker, once per request: the first verdict counts, later ones change nothing.
  // Returns whether the breaker is open now. Logs when it opens and when it closes again. The verdict uses up the probe the request
  // holds, if any.
  function reportOutage(watch, outcome) {
    if (!watch.reported) {
      watch.reported = true;
      const isProbe = watch.probe;
      watch.probe = false;
      const open = outage.record(outcome, isProbe);
      if (open !== outageOpen) {
        outageOpen = open;
        logger.line(open
          ? `outage: ${OUTAGE.threshold} requests failed in a row; requests go to the fallback profile ${fallbackRoute.name} for ${OUTAGE.openMs / 1000} s`
          : 'outage: the main provider answers again; requests go to the main provider');
      }
    }
    return outageOpen;
  }

  // The fallback route of a request the breaker has taken. Null when the fallback profile cannot take it; a thinking block in the
  // history is logged as the reason, because the request then stays on the main provider.
  async function outageVia(pool, source, ctx, session, req, virtualModel, signal) {
    const via = await toFallback(pool, source, ctx, session, req, virtualModel, signal);
    if (via === null) {
      const doc = parseBody(source);
      if (doc !== null && hasThinkingBlock(doc)) logger.line('outage: fallback refused because the history has a thinking block; the request stays on the main provider');
    }
    return via;
  }

  // A request through one account pool (the profile's own, or the fallback profile's when route is the fallback route). Every
  // attempt uses the key of the account the pool picks for the session, and a subagent takes an account of its role when one
  // is free. The answer decides the next step: auth (401) rereads the key once and then benches the account; quota (402, 429
  // with a reset) benches it and resends at once; throttle (429) retries on the account until the refusals bench it; forbidden
  // (403) is answered to the client and benches the account after three in a row; infra (5xx, transport failure) is retried
  // twice on the account, then once on the next account without a bench, then answered. When no account is free, the request
  // goes to the fallback profile (allowFallback, which is false for a request already there) or gets the local answer. `xlate` is
  // the translation of the request (null when it goes to the provider unchanged). Resolves { status, attempts }.
  // The breaker of a watched request is reported once more when the request ends, so a probe that no answer used up is freed.
  async function poolRequest(args) {
    const watch = outageWatch(args.route, args.req, args.ctx, args.session);
    try {
      return await poolAttempts({ ...args, watch });
    } finally {
      if (watch !== null) reportOutage(watch, 'abandoned');
    }
  }

  // The attempts of one request through a pool; `watch` is the request's part in the outage breaker (outageWatch), or null.
  async function poolAttempts({ req, res, body, source, xlate, ctx, abort, session, agent, virtualModel = null, route, allowFallback = true, watch }) {
    // env is the environment of the route: the fallback profile's own when the request is on the fallback route.
    const { pool, gateOf, env } = route;
    const tries = new Map(); // account -> attempts of this request by answer kind
    const role = accountsLib.agentRole(pool.view(), env, session, agent); // a subagent takes an account of its role when one is free
    const avoid = [];
    let infraFirst = null;
    let final = null; // the last infra answer; sent when the request has no account left
    let previous = null;
    let attempts = 0;
    // A provider answer of this request failed (an infra answer that is not a key the transport refuses). It decides the verdict of the
    // request when its final answer is a refused key: the failure of the provider is not hidden by that answer.
    let providerFailed = false;
    const dropFinal = () => {
      if (final && final.held) final.held.upstreamRes.destroy();
      final = null;
    };
    // The request goes on to the fallback route (no further fallback from there): its answer is the answer of this request.
    const goVia = async (via) => {
      const nested = await poolRequest({
        req, res, body: via.body, source, xlate: via.xlate, ctx: via.ctx, abort, session, agent, virtualModel, route: via.route, allowFallback: false,
      });
      return { ...nested, attempts: attempts + nested.attempts };
    };
    // The final infra answer is the verdict of the request. When the breaker is open now and the fallback pool takes the request, the
    // held answer is dropped and the request runs there: no answer has reached the client. Otherwise the held answer is sent as it is.
    // The fallback is checked again right before the request goes there (no await in between), so its pool cannot be exhausted by then.
    const answerFinal = async () => {
      if (watch !== null) {
        const open = reportOutage(watch, providerFailed ? 'infra' : 'abandoned');
        const via = open && fallbackTakes(session) ? await outageVia(pool, source, ctx, session, req, virtualModel, abort.signal) : null;
        if (via && fallbackTakes(session)) {
          dropFinal();
          via.commit();
          return goVia(via);
        }
      }
      await forwardAnswer(res, final, xlate);
      return { status: final.status, attempts };
    };
    // An open breaker sends the request to the fallback profile before an account is chosen, when the fallback pool takes it. A probe
    // goes to the main provider. Without a fallback account the request stays on the main provider.
    if (watch !== null) {
      const decision = outage.next();
      if (decision === 'probe') watch.probe = true;
      if (decision === 'fallback' && fallbackTakes(session)) {
        const via = await outageVia(pool, source, ctx, session, req, virtualModel, abort.signal);
        if (via && fallbackTakes(session)) {
          via.commit();
          return goVia(via);
        }
      }
    }
    for (;;) {
      pool.refresh();
      const byRole = role === null ? null : accountsLib.select(pool.view(), env, { session, role, avoid, now: Date.now() });
      const pick = byRole?.ok ? byRole : accountsLib.select(pool.view(), env, { session, avoid, now: Date.now() });
      if (!pick.ok) {
        if (final) return answerFinal();
        // Only an exhausted pool goes to the fallback profile. A strict pin (pinned_exhausted) never moves: it gets its own answer.
        const via = allowFallback && pick.reason === 'exhausted' ? await toFallback(pool, source, ctx, session, req, virtualModel, abort.signal) : null;
        if (via) {
          // The request leaves the main pool here. Its verdict is the provider's failure when one of its attempts failed, else none: the
          // probe it may hold is freed.
          if (watch !== null) reportOutage(watch, providerFailed ? 'infra' : 'abandoned');
          via.commit();
          return goVia(via);
        }
        // The provider failed on this request and no account is left: its verdict is the failure, not the local answer below.
        if (watch !== null && providerFailed) reportOutage(watch, 'infra');
        return { status: answerExhausted(res, pick, pool, env, xlate), attempts };
      }
      if (route === mainRoute) onFallback.delete(session ?? '');
      const account = pick.account;
      if (previous !== null && previous !== account) counters.rotations += 1;
      previous = account;
      const count = tries.get(account) ?? { auth: 0, throttle: 0, infra: 0 };
      tries.set(account, count);

      const slot = await gateOf(account).acquire(abort.signal).catch(() => null);
      if (!slot) return { status: '-', attempts };
      attempts += 1;
      let outcome;
      try {
        outcome = await oneAttempt({ req, res, body, xlate, ctx, abort, key: pool.key(account), account, session, pool, env, virtualModel, watch });
      } finally {
        slot();
      }
      const now = Date.now();
      const retryDelay = (n) => (outcome.retryAfterMs ?? jittered(n));

      if (outcome.kind === 'aborted') return { status: '-', attempts };
      // Every answer of the provider but an infra failure is a verdict that the provider answers (a 2xx or 3xx was reported in oneAttempt,
      // before its body was sent; the report is once per request, so this one changes nothing for it).
      if (watch !== null && outcome.kind !== 'infra') reportOutage(watch, 'ok');
      if (outcome.kind === 'success') {
        dropFinal();
        return { status: outcome.status, attempts };
      }
      if (outcome.kind === 'other') {
        await forwardAnswer(res, outcome, xlate);
        return { status: outcome.status, attempts };
      }
      if (outcome.kind === 'forbidden') {
        accountsLib.refuse(pool.view(), env, { session, account, reason: 'forbidden', now });
        await forwardAnswer(res, outcome, xlate);
        return { status: outcome.status, attempts };
      }
      // The held answer is dropped unless it is the one sent to the client (the final infra answer).
      const drop = () => {
        if (outcome.held) outcome.held.upstreamRes.destroy();
      };
      if (outcome.kind === 'auth') {
        drop();
        if (count.auth === 0) {
          count.auth = 1;
          counters.retry_attempts += 1;
          if (pool.reread(account)) continue;
        }
        if (pool.view().accounts.some((entry) => entry.id === account)) {
          accountsLib.markFailure(pool.view(), env, { session, account, reason: ACCOUNT_REASONS.AUTH_REJECTED, resetAt: now + AUTH_REJECTED_BENCH_MS, now });
        }
        continue;
      }
      if (outcome.kind === 'quota') {
        drop();
        const current = pool.view();
        const resetAt = outcome.cls.resetAt ?? now + BILLING_BENCH_MS;
        accountsLib.markFailure(current, env, { session, account, reason: outcome.cls.reason, resetAt, now });
        accountsLib.saveLastQuota(current, env, account, { status: outcome.status, headers: outcome.kept, body: outcome.text, resetAt });
        continue;
      }
      if (outcome.kind === 'throttle') {
        drop();
        if (accountsLib.refuse(pool.view(), env, { session, account, reason: 'throttle', now }).benched) continue;
        count.throttle += 1;
        counters.retry_attempts += 1;
        if (!(await sleep(retryDelay(count.throttle - 1), abort.signal))) return { status: '-', attempts };
        continue;
      }
      // infra: one attempt and two retries on the first account of the request, one attempt on the next account.
      // A header value Node refuses (this account's key) fails the same way on a retry, so it goes straight to the next account.
      infraFirst = infraFirst ?? account;
      count.infra += 1;
      if (!outcome.invalid) providerFailed = true;
      if (!outcome.invalid && count.infra < (account === infraFirst ? 3 : 1)) {
        drop();
        counters.retry_attempts += 1;
        if (!(await sleep(retryDelay(count.infra - 1), abort.signal))) return { status: '-', attempts };
        continue;
      }
      dropFinal();
      final = outcome;
      if (account === infraFirst) {
        avoid.push(account);
        continue;
      }
      return answerFinal();
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      logger.line(`handler failure: ${error && error.code ? error.code : 'internal'}`);
      if (!res.headersSent) sendJson(res, 502, errorBody('internal proxy error'));
      else res.destroy();
    });
  });
  // The proxy imposes no total time on a request or a response: queued clients and long
  // streams are limited by the clients themselves.
  server.requestTimeout = 0;

  async function shutdown(reason) {
    if (stopping) return;
    stopping = true;
    clearIdle();
    server.close();
    server.closeIdleConnections();
    if (inflight > 0) {
      await Promise.race([
        new Promise((done) => { idleWaiter = done; }),
        sleep(opts.stopGraceMs, new AbortController().signal),
      ]);
    }
    server.closeAllConnections();
    if (readInteger(join(stateDir, 'proxy.pid')) === process.pid) removeStateFiles(stateDir);
    writeCounters();
    logger.line(`shutdown (${reason}) pid=${process.pid}`);
    process.exit(0);
  }

  server.on('error', (error) => {
    process.stderr.write(`provider-proxy: cannot listen on 127.0.0.1:${opts.port}: ${error.code ?? 'error'}\n`);
    process.exit(EXIT.FAILURE);
  });
  server.listen(opts.port, '127.0.0.1', () => {
    port = server.address().port;
    try {
      writeAtomic(join(stateDir, 'proxy.port'), `${port}\n`);
      writeAtomic(join(stateDir, 'proxy.target'), `${opts.upstream.target}\n`);
      writeAtomic(join(stateDir, 'proxy.pid'), `${process.pid}\n`);
    } catch (error) {
      process.stderr.write(`provider-proxy: cannot write state files: ${error.code ?? 'error'}\n`);
      process.exit(EXIT.FAILURE);
    }
    writeCounters();
    logger.line(`started pid=${process.pid} address=127.0.0.1:${port} upstream=${opts.upstream.target} limit=${opts.maxConcurrency}`);
    armIdle();
    onReady(port);
  });

  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => void shutdown(signal));
  // An unexpected error in one request must never terminate the server.
  process.on('uncaughtException', (error) => logger.line(`uncaught error: ${error && error.code ? error.code : 'internal'}`));
  process.on('unhandledRejection', (error) => logger.line(`unhandled rejection: ${error && error.code ? error.code : 'internal'}`));
  return server;
}

// Reads the whole request body into memory up to maxBytes; keeps draining (and discarding)
// an oversized body so the 413 answer can still be delivered.
function readBody(req, maxBytes, signal) {
  return new Promise((done) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    const finish = (value) => {
      if (finished) return;
      finished = true;
      done(value);
    };
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        finish({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ body: Buffer.concat(chunks) }));
    req.on('error', () => finish({ aborted: true }));
    req.on('aborted', () => finish({ aborted: true }));
    signal.addEventListener('abort', () => finish({ aborted: true }), { once: true });
  });
}

// The pool of the fallback profile named by the profile's accountPool.fallbackProfile: its own accounts, its own upstream.
// Throws a ProfileError or an OptionError with a message that names no key.
function openFallback(opts, env, token) {
  const fallbackEnv = fallbackEnvOf(env);
  const profile = loadProfile(fallbackEnv, { name: opts.profile.accountPool.fallbackProfile, file: opts.profile.file, onWarning: () => {} }).profile;
  const pool = createAccountPool(profile, fallbackEnv, token, (line) => process.stderr.write(`provider-proxy: ${line}\n`));
  return { pool, profile, upstream: parseUpstream(profile.baseUrl), env: fallbackEnv };
}

// The environment of the fallback profile. The gateway's state directory, key file, base URL and router switch belong to the
// gateway's own profile: the fallback profile reads its own stateDir and key sources, so its pool never shares accounts/state.json
// with the main pool, and it never gets the router of the main profile (it has no router module).
const GATEWAY_ONLY_ENV = ['OMC_PROVIDER_STATE_DIR', 'OMC_PROVIDER_API_KEY_FILE', 'OMC_PROVIDER_BASE_URL', 'OMC_PROVIDER_ROUTER'];
function fallbackEnvOf(env) {
  const copy = { ...env };
  for (const name of GATEWAY_ONLY_ENV) delete copy[name];
  return copy;
}

// Refuses a fallback profile whose state directory is the one of the profile: both pools would then keep one accounts/state.json.
function checkFallbackStateDir(profile, fallback, env) {
  if (stateDirOf(fallback, fallbackEnvOf(env)) === stateDirOf(profile, env)) {
    throw new OptionError(`the fallback profile ${fallback.name} and the profile ${profile.name} share a state directory; give ${fallback.name} its own stateDir`);
  }
  return fallback;
}

// ClawRouter identity headers for the profile a request goes to, from the client's agent and session ids, and only with
// quota.adapter clawrouter-usage. Each route builds its own, so a fallback request carries its own profile's setting.
function routerHeadersOf(profile) {
  return (clientHeaders) => (profile && profile.quota.adapter === 'clawrouter-usage' ? clawrouter.identityHeaders(clientHeaders) : {});
}

function serve(opts, env) {
  let key = null;
  if (!opts.pool) {
    const result = obtainKey(opts.keySources, env);
    if (result.error) {
      process.stderr.write(`provider-proxy: ${redactText(result.error)}\n`);
      return EXIT.MISSING;
    }
    key = result.key;
  }
  let token = null;
  if (opts.clientTokenFile) {
    try {
      token = readFileSync(opts.clientTokenFile, 'utf8').trim();
    } catch {
      token = '';
    }
    if (!token) {
      process.stderr.write('provider-proxy: the client token file cannot be read or is empty\n');
      return EXIT.CONFIG;
    }
  }
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  if (opts.fallbackWarning) process.stderr.write(`provider-proxy: ${redactText(opts.fallbackWarning)}\n`);
  if (opts.profile && opts.profile.router.enabled) {
    try {
      opts.routerModule = routerLib.loadModule(opts.profile.router.module);
    } catch (error) {
      process.stderr.write(`provider-proxy: the router module cannot be loaded: ${error.code ?? 'error'}\n`);
      return EXIT.CONFIG;
    }
  }
  if (opts.pool) {
    const pool = createAccountPool(opts.profile, env, token, (line) => process.stderr.write(`provider-proxy: ${line}\n`));
    if (pool.usableCount() === 0) {
      process.stderr.write('provider-proxy: no account has a usable API key\n');
      return EXIT.MISSING;
    }
    let fallback = null;
    if (opts.fallbackProfile) {
      try {
        fallback = openFallback(opts, env, token);
      } catch (error) {
        process.stderr.write(`provider-proxy: ${redactText(error.message)}\n`);
        return EXIT.CONFIG;
      }
      if (fallback.pool.usableCount() === 0) {
        process.stderr.write('provider-proxy: the fallback profile has no account with a usable API key\n');
        return EXIT.MISSING;
      }
    }
    startServer(opts, { pool, env, fallback }, token, () => {});
  } else {
    startServer(opts, { key, env }, token, () => {});
  }
  return null; // keeps running
}

// --- control commands -----------------------------------------------------------------------------

export function pidGone(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    // EPERM means the process exists under another uid: it is alive, and lockOwnerAlive treats it the same way.
    return error?.code === 'ESRCH';
  }
  try {
    // A zombie still answers signal 0; its state letter is Z.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
}

const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function runningServer(dir) {
  const state = proxyState.readProxyState(dir);
  return proxyState.isLive(state) ? state : null;
}

export async function stopServer(dir, state) {
  try {
    process.kill(state.pid, 'SIGTERM');
  } catch { /* gone already */ }
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline && !pidGone(state.pid)) await pause(STOP_POLL_MS);
  if (!pidGone(state.pid)) {
    try {
      process.kill(state.pid, 'SIGKILL');
    } catch { /* gone already */ }
    const killDeadline = Date.now() + STOP_WAIT_MS;
    while (Date.now() < killDeadline && !pidGone(state.pid)) await pause(STOP_POLL_MS);
  }
  if (!pidGone(state.pid)) return false; // still alive: the state files stay, so status and a later stop still find it
  removeStateFiles(dir);
  return true;
}

function lockOwnerAlive(lock) {
  const owner = readInteger(join(lock, 'pid'));
  if (Number.isInteger(owner) && owner >= 2) {
    try {
      process.kill(owner, 0);
      return true;
    } catch (error) {
      return Boolean(error && error.code === 'EPERM');
    }
  }
  try {
    return Date.now() - statSync(lock).mtimeMs < 2000; // the owner has not written its pid yet
  } catch {
    return false;
  }
}

async function acquireStartLock(dir) {
  const lock = join(dir, 'start.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`);
      return lock;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (!lockOwnerAlive(lock)) {
      rmSync(lock, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= deadline) return null;
    await pause(50);
  }
}

function ensureClientToken(opts) {
  const file = join(opts.stateDir, 'client-token');
  if (opts.clientToken === 'none') {
    rmSync(file, { force: true });
    return null;
  }
  if (opts.clientToken === 'auto') {
    let existing = '';
    try {
      existing = readFileSync(file, 'utf8').trim();
    } catch { /* none yet */ }
    if (!existing) writeAtomic(file, `${randomBytes(32).toString('hex')}\n`);
    return file;
  }
  let existing = '';
  try {
    existing = readFileSync(file, 'utf8').trim();
  } catch { /* none yet */ }
  if (existing !== opts.clientToken) writeAtomic(file, `${opts.clientToken}\n`);
  return file;
}

// The pool gets the profile name and the profile file, never a key: the server reads the keys itself.
function serverArguments(opts, tokenFile) {
  const args = ['_serve', '--upstream', opts.upstream.target, '--state-dir', opts.stateDir];
  // The server reads the same profile file as the control command, whether or not the pool is on.
  if (opts.profile) args.push('--profile', opts.profile.name, '--profiles-file', opts.profile.file);
  for (const [name, [flag]] of Object.entries(INT_OPTIONS)) args.push(flag, String(opts[name]));
  if (!opts.pool) {
    if (opts.keySources.command) args.push('--api-key-command', opts.keySources.command);
    if (opts.keySources.file) args.push('--api-key-file', opts.keySources.file);
    if (opts.keySources.env) args.push('--api-key-env', opts.keySources.env);
  }
  for (const pattern of opts.patternSources) args.push('--non-retryable-pattern', pattern);
  if (!opts.hostCheck) args.push('--no-host-check');
  if (tokenFile) args.push('--client-token-file', tokenFile);
  if (opts.recordHeadersFile) args.push('--record-headers-file', opts.recordHeadersFile);
  return args;
}

async function waitReady(dir, child, exited) {
  const deadline = Date.now() + START_WAIT_MS;
  while (Date.now() < deadline) {
    if (exited.value) return { exited: exited.value };
    const state = proxyState.readProxyState(dir);
    if (state && state.pid === child.pid) {
      const health = await proxyState.probeHealth(state.port, HEALTH_TIMEOUT_MS);
      if (health) return { state, health };
    }
    await pause(START_POLL_MS);
  }
  return { timeout: true };
}

const normalizeTarget = (text) => String(text ?? '').trim().replace(/\/+$/, '');

// Concurrency limit of the server: per account with the pool, otherwise the global limit.
const limitOf = (opts) => (opts.pool ? opts.profile.accountPool.maxConcurrencyPerAccount : opts.maxConcurrency);

// What the server serves: the model id, wireApi and tool shim switch of each tier of the profile and of the fallback profile, the
// router settings, and a digest of the extra values of each of the two profiles (see valuesDigestOf). A running server keeps what it
// started with; `start` compares it (see alreadyRunning) and replaces it for another target, another wire API, another model id of a
// translated tier, another tool shim switch or other extra values. The health document carries it as `settings`.
const TIER_ORDER = ['opus', 'sonnet', 'haiku'];
// A tier with the tool shim on adds a field, so switching the shim on or off changes the value and `start` replaces the server.
const tiersOf = (models) => TIER_ORDER.map((tier) => {
  const entry = [models?.[tier]?.id ?? null, models?.[tier]?.wireApi ?? 'anthropic'];
  return models?.[tier]?.toolShim === true ? [...entry, 'toolShim'] : entry;
});
// A digest of the values the server applies to each request of a profile: the extra headers and body, the affinity header and the keyless
// mode. Empty without a profile and while the profile keeps their defaults. Only the digest reaches the health document.
const valuesDigestOf = (profile) => {
  if (!profile) return '';
  const { extraHeaders, extraBody, sessionAffinityHeader } = profile;
  const keyless = isKeyless(profile);
  if (Object.keys(extraHeaders).length === 0 && Object.keys(extraBody).length === 0 && sessionAffinityHeader === null && !keyless) return '';
  return createHash('sha256').update(JSON.stringify({ extraHeaders, extraBody, sessionAffinityHeader, keyless })).digest('hex');
};
const SETTINGS_PARTS = ['models', 'fallback', 'router'];
const settingsObjectOf = (opts) => {
  const router = opts.profile ? opts.profile.router : null;
  return {
    models: opts.profile ? tiersOf(opts.profile.models) : null,
    fallback: opts.fallbackProfile ? tiersOf(opts.fallbackProfile.models) : null,
    router: {
      enabled: router?.enabled ?? false, module: router?.module ?? null, virtualModels: router?.virtualModels ?? [], timeoutMs: router?.timeoutMs ?? null,
      // The router sends a request it has no tier for to the default tier; absent while the router is off.
      default: router?.enabled ? opts.profile.models.default : undefined,
    },
    values: valuesDigestOf(opts.profile),
    fallbackValues: valuesDigestOf(opts.fallbackProfile),
  };
};

const settingsOf = (opts) => JSON.stringify(settingsObjectOf(opts));
// The settings a health document reports, parsed; null when it reports none (a server of an older version).
const parsedSettingsOf = (health) => {
  if (typeof health.settings !== 'string') return null;
  try {
    return JSON.parse(health.settings);
  } catch {
    return null;
  }
};
// The wireApi of each tier of a settings part. The fallback profile's wireApis count only when both sides have a fallback profile: one
// that appears, disappears or breaks is a settings difference (kept with a warning), not a wire API change.
const tierWireApisOf = (tiers) => JSON.stringify(tiers?.map((tier) => tier[1]) ?? null);
const wireApisDiffer = (running, wanted) => tierWireApisOf(running.models) !== tierWireApisOf(wanted.models)
  || Boolean(running.fallback && wanted.fallback && tierWireApisOf(running.fallback) !== tierWireApisOf(wanted.fallback));
// The model id of each translated tier of a settings part. A translated request goes to the id the server started with, so a changed id
// needs a new server. The id of an anthropic tier is sent unchanged and is only reported.
const translatedIdsOf = (tiers) => JSON.stringify(tiers?.filter((tier) => tier[1] !== 'anthropic').map((tier) => tier[0]) ?? null);
const translatedIdsDiffer = (running, wanted) => translatedIdsOf(running.models) !== translatedIdsOf(wanted.models)
  || Boolean(running.fallback && wanted.fallback && translatedIdsOf(running.fallback) !== translatedIdsOf(wanted.fallback));
// The tool shim switch of each tier of a settings part: a tier with the shim on carries the 'toolShim' field (see tiersOf).
const toolShimsOf = (tiers) => JSON.stringify(tiers?.map((tier) => tier[2] === 'toolShim') ?? null);
const toolShimsDiffer = (running, wanted) => toolShimsOf(running.models) !== toolShimsOf(wanted.models)
  || Boolean(running.fallback && wanted.fallback && toolShimsOf(running.fallback) !== toolShimsOf(wanted.fallback));
// The request values of the profile, and those of the fallback profile when both sides have one. A server that does not report a digest
// counts as one with default values.
const valuesDiffer = (running, wanted) => (running.values ?? '') !== wanted.values
  || Boolean(running.fallback && wanted.fallback && (running.fallbackValues ?? '') !== wanted.fallbackValues);
// True when the profile or the fallback profile translates a tier.
const translatesOf = (opts) => wire.usesTranslation(opts.profile?.models) || wire.usesTranslation(opts.fallbackProfile?.models);

// Start check. Without the pool one key source must yield a key. With the pool at least one account must; accounts
// without a usable key are named by id and left out of the pool.
function checkKeys(opts, env) {
  if (!opts.pool) {
    const keyResult = obtainKey(opts.keySources, env);
    if (keyResult.error) process.stderr.write(`provider-proxy: ${redactText(keyResult.error)}\n`);
    return !keyResult.error;
  }
  const { keys, failed } = readAccountKeys(accountsOf(opts.profile), env);
  const unusable = failed.map((entry) => entry.id).join(', ');
  if (keys.size === 0) {
    process.stderr.write(`provider-proxy: no account has a usable API key (${unusable})\n`);
    return false;
  }
  if (failed.length > 0) process.stderr.write(`provider-proxy: accounts without a usable API key are left out: ${unusable}\n`);
  return true;
}

export async function commandStart(opts, env) {
  if (opts.fallbackWarning) process.stderr.write(`provider-proxy: ${redactText(opts.fallbackWarning)}\n`);
  if (!checkKeys(opts, env)) return EXIT.MISSING;
  const dir = opts.stateDir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  // Returns the exit code when start is finished (a live server is reused, or it could not be stopped), null to start.
  // A running server on another target, with other wire APIs, with other ids of a translated tier, another tool shim switch or with
  // other extra values (extra headers and body, affinity header, keyless mode) is replaced. The wire APIs, translated ids, tool shim
  // switches and extra values of the fallback profile count only when the running server and this start both have one. A server that
  // reports no settings is replaced when this start translates or sets extra values. Any other difference (router, ids of an anthropic
  // tier, or a fallback profile that appears, disappears or breaks) keeps the server with a warning: stopping it would cut the sessions
  // that use it.
  const replaceServer = async (state, what) => {
    if (await stopServer(dir, state)) return null;
    process.stderr.write(`provider-proxy: pid=${state.pid} runs ${what} and could not be stopped; its state files are kept\n`);
    return EXIT.FAILURE;
  };
  const alreadyRunning = async (state) => {
    if (normalizeTarget(state.target) !== opts.upstream.target) return replaceServer(state, 'another target');
    const health = await proxyState.probeHealth(state.port, HEALTH_TIMEOUT_MS);
    if (health && health.settings !== settingsOf(opts)) {
      const running = parsedSettingsOf(health);
      const wanted = settingsObjectOf(opts);
      if (running && (wireApisDiffer(running, wanted) || toolShimsDiffer(running, wanted))) return replaceServer(state, 'other wire APIs or another tool shim switch');
      if (running && valuesDiffer(running, wanted)) return replaceServer(state, 'other request values');
      if (running ? translatedIdsDiffer(running, wanted) : translatesOf(opts) || wanted.values !== '' || wanted.fallbackValues !== '') {
        return replaceServer(state, running ? 'other model ids of a translated tier' : 'settings it does not report while the profile translates or sets extra values');
      }
      // A part an older server does not report counts as empty, so it is no difference while this start has nothing to put there.
      const differing = running ? SETTINGS_PARTS.filter((part) => JSON.stringify(running[part] ?? '') !== JSON.stringify(wanted[part] ?? '')) : null;
      const what = differing ? `other ${differing.join(', ')}` : 'settings that it does not report (an older server)';
      if (differing?.length !== 0) process.stderr.write(`provider-proxy: pid=${state.pid} runs ${what}; it is kept, because stopping it would cut the sessions that use it. Run stop and then start to apply the profile\n`);
    }
    const limit = health ? health.limit : '?';
    const note = health && limit !== limitOf(opts) ? '; changing the limit requires stop and start' : '';
    process.stdout.write(`already running pid=${state.pid} port=${state.port} limit=${limit}${note}\n`);
    return EXIT.OK;
  };

  let state = runningServer(dir);
  const early = state ? await alreadyRunning(state) : null;
  if (early !== null) return early;

  const lock = await acquireStartLock(dir);
  if (!lock) {
    process.stderr.write('provider-proxy: start in progress, try again shortly\n');
    return EXIT.MISSING;
  }
  try {
    // Another starter may have finished while this one waited for the lock.
    state = runningServer(dir);
    const late = state ? await alreadyRunning(state) : null;
    if (late !== null) return late;
    removeStateFiles(dir); // stale files of a killed server

    const tokenFile = ensureClientToken(opts);
    const outFd = openSync(join(dir, 'server.out'), 'a', 0o600);
    const child = spawn(process.execPath, [SELF, ...serverArguments(opts, tokenFile)], {
      detached: true, stdio: ['ignore', outFd, outFd], env,
    });
    closeSync(outFd);
    const exited = { value: null };
    child.once('exit', (code, signal) => { exited.value = { code, signal }; });
    child.once('error', (error) => { exited.value = { code: null, signal: null, error: error.code ?? 'error' }; });
    const ready = await waitReady(dir, child, exited);
    if (ready.state) {
      child.unref();
      process.stdout.write(`started pid=${ready.state.pid} port=${ready.state.port} limit=${ready.health.limit}\n`);
      return EXIT.OK;
    }
    const why = ready.exited ? `the server exited (code ${ready.exited.code ?? ready.exited.signal ?? 'unknown'}) before it was ready` : 'the server was not ready in time';
    if (ready.timeout) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch { /* gone already */ }
    }
    process.stderr.write(`provider-proxy: ${why}; see ${join(dir, 'server.out')} and ${join(dir, 'proxy.log')}\n`);
    return EXIT.FAILURE;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// vision --timeout <value> [--model <extra model>]: the timeout of the vision bridge. The running gateway reads the file at each
// bridge call, so the value applies to the next call. Without --model it is the timeout of every model; with it, of that model.
async function commandVision(parsed, env) {
  const profile = loadProfileOption(parsed, env);
  const dir = resolveStateDir(parsed, env, profile);
  const timeoutMs = parseTimeoutMs(parsed.flags.timeout);
  if (timeoutMs === null) {
    throw new OptionError('--timeout must be a whole number of seconds, or a whole number with s or ms, up to 2147483647 ms');
  }
  const model = nonEmpty(parsed.flags.model);
  if (model !== null && !(profile && Object.hasOwn(profile.extraModels, model))) {
    throw new OptionError('--model must name an extra model of the profile');
  }
  const saved = readVisionSettings(dir);
  if (model === null) {
    saved.timeoutMs = timeoutMs;
  } else {
    saved.models = { ...(saved.models ?? {}), [model]: timeoutMs };
  }
  mkdirSync(join(dir, 'route'), { recursive: true, mode: 0o700 });
  writeAtomic(join(dir, SETTINGS_FILE), `${JSON.stringify(saved)}\n`);
  process.stdout.write(`vision timeout ${timeoutMs} ms${model === null ? '' : ` for ${model}`}\n`);
  return EXIT.OK;
}

export async function commandStop(dir) {
  const state = runningServer(dir);
  if (!state) {
    removeStateFiles(dir);
    const lock = join(dir, 'start.lock');
    if (existsSync(lock) && !lockOwnerAlive(lock)) rmSync(lock, { recursive: true, force: true });
    process.stdout.write('not running\n');
    return EXIT.OK;
  }
  if (!(await stopServer(dir, state))) {
    process.stderr.write(`provider-proxy: pid=${state.pid} is still running after the stop; its state files are kept\n`);
    return EXIT.FAILURE;
  }
  process.stdout.write(`stopped pid=${state.pid} counters=${join(dir, 'counters.json')}\n`);
  return EXIT.OK;
}

async function commandStatus(dir, json) {
  const state = runningServer(dir);
  const health = state ? await proxyState.probeHealth(state.port, HEALTH_TIMEOUT_MS) : null;
  const counters = health ?? readCounters(dir);
  if (json) {
    process.stdout.write(`${JSON.stringify({
      running: Boolean(state),
      pid: state ? state.pid : null,
      port: state ? state.port : null,
      upstream: state ? state.target : null,
      counters,
    })}\n`);
  } else if (state) {
    process.stdout.write(`running pid=${state.pid} port=${state.port} limit=${counters ? counters.limit : '?'} active=${health ? health.active : '?'}\n`);
  } else {
    process.stdout.write('not running\n');
  }
  return state ? EXIT.OK : EXIT.FAILURE;
}

async function main(argv, env) {
  let parsed;
  try {
    if (!['start', 'stop', 'status', 'vision', '_serve'].includes(argv[0])) {
      throw new OptionError('usage: provider-proxy.mjs start|stop|status|vision [--json] [options]');
    }
    parsed = parseArgs(argv);
    if (parsed.command === 'vision') return await commandVision(parsed, env);
    if (parsed.command === 'stop' || parsed.command === 'status') {
      const profile = loadProfileOption(parsed, env);
      const dir = resolveStateDir(parsed, env, profile);
      return parsed.command === 'stop' ? await commandStop(dir) : await commandStatus(dir, Boolean(parsed.flags.json));
    }
    const opts = resolveOptions(parsed, env);
    if (parsed.command === 'start') return await commandStart(opts, env);
    return serve(opts, env);
  } catch (error) {
    if (error instanceof OptionError) {
      process.stderr.write(`provider-proxy: ${redactText(error.message)}\n`);
      return EXIT.CONFIG;
    }
    throw error;
  }
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(SELF);
  } catch {
    return false;
  }
}

if (isMain()) {
  // The switches of the user's settings.json go into the environment before main reads it (see lib/user-switches.cjs).
  loadUserSwitches(process.env);
  main(process.argv.slice(2), process.env).then((code) => {
    if (code !== null && code !== undefined) process.exitCode = code;
  });
}
