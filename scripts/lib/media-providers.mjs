// Providers of the background media tools. An adapter has the interface { available, start, poll, download, cancel? }:
// start sends the request and returns a handle, poll reports 'running', 'done' or 'failed', download returns where the
// output is (a URL to fetch or a local file), and cancel stops a running request (it may throw; the worker records that).
// A fal or gateway API request has its own window (REQUEST_TIMEOUT_MS), not cut to the attempt's remaining time; the start gets
// the attempt's window instead, as it is paid. The worker decides a timeout after each reply, so a reply that arrives late is
// still used. Three adapters are built in: fal (the public queue protocol: POST <base>/<model>, then status_url and
// response_url), gateway (a local or configured media gateway: POST videos/generations, GET and DELETE videos/{id}, with the
// job's idempotency key on the start request) and command (a configured executable that gets the request as JSON on stdin and
// prints {"path": "<absolute file>"} on stdout) and letta (Letta Cloud video, used only with OMC_VIDEO_PROVIDER=letta; see
// media-letta.mjs). None of them runs through a shell.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';
import { lettaVideoAdapter, videoProviderSwitch } from './media-letta.mjs';
import { statusFailure, transportFailure } from './media-request.mjs';

const MIB = 1024 * 1024;
const CONFIG_FILE_NAME = '.omc-config.json';
// The download guard is compiled with the plugin (src/utils/ssrf-guard.ts). The scripts run without the TypeScript sources.
const SSRF_GUARD_URL = new URL('../../dist/utils/ssrf-guard.js', import.meta.url).href;

export const DEFAULT_MAX_BYTES = 16 * MIB;
export const DEFAULT_TIMEOUT_MS = 300_000;
export const MUSIC_MIN_TIMEOUT_MS = 120_000;
// A finished result is downloaded even when the attempt's deadline has passed: this is the window it gets.
export const RESULT_GRACE_MS = 60_000;
// A cancel is sent after the attempt's deadline, so it has its own budget.
const CANCEL_TIMEOUT_MS = 30_000;
// A poll and the JSON of a reply get this window; a cancel has its own, and the start gets the attempt's window (see
// falAdapter.start). The file download of a finished result is not under this window: it gets the time left until its result
// deadline (see saveDownload). None of these is cut to the attempt's remaining time.
const REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_FAL_BASE_URL = 'https://queue.fal.run';
export const PROVIDER_NAMES = ['fal', 'command', 'gateway', 'letta'];

const KINDS = ['video', 'music'];
const MAX_RETRIES = 5;
const MAX_REDIRECTS = 3;
const COMMAND_OUTPUT_LIMIT = MIB;
const ERROR_EXCERPT_CHARS = 300;

// Known media types; anything else takes the extension of the file name, or bin.
const EXTENSIONS = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
};

// The abort signal of one HTTP request: the request window, and the caller's signal when there is one.
function requestSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  // AbortSignal.any holds its sources weakly: on Node 20 a timeout source that nothing else references can be garbage
  // collected, and the request is then never cut. A listener keeps it until it fires.
  timeout.addEventListener('abort', () => {}, { once: true });
  return AbortSignal.any([signal, timeout]);
}

/**
 * fetch for a media request. A request that got no reply (a refused, reset or timed-out connection) is marked transient: a status
 * poll or a download may send it again, and media-request.mjs says whether a start may have created the job. The message names
 * the error kind only.
 */
async function sendRequest(url, init) {
  try {
    return await fetch(url, init);
  } catch (error) {
    throw Object.assign(transportFailure(`media request got no reply: ${error?.name ?? 'error'}`, error), { transient: true });
  }
}

function isLoopbackHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/** https URLs, and http URLs to a loopback address (for a local provider). Anything else is refused. */
export function isAllowedMediaUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

function positiveNumber(value, path) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${path} must be a positive number`);
  }
  return value;
}

function providerName(value, path) {
  if (value === undefined) return undefined;
  if (!PROVIDER_NAMES.includes(value)) {
    throw new Error(`${path} "${value}" is not a provider: use fal, command, gateway or letta`);
  }
  return value;
}

function sameOrigin(url, base) {
  try {
    return new URL(url).origin === new URL(base).origin;
  } catch {
    return false;
  }
}

/**
 * The media settings: the `media` section of the user config file (.omc-config.json in the Claude config directory).
 * A missing file or section gives the defaults. A wrong value throws and names its key.
 */
export function readMediaConfig(configDir = getClaudeConfigDir()) {
  const file = join(configDir, CONFIG_FILE_NAME);
  let raw = {};
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      throw new Error(`${file} is not valid JSON`);
    }
  }
  const media = raw && typeof raw.media === 'object' && raw.media !== null ? raw.media : {};

  const maxMb = positiveNumber(media.maxMb, 'media.maxMb');
  const falBaseUrl = media.falBaseUrl ?? DEFAULT_FAL_BASE_URL;
  if (typeof falBaseUrl !== 'string' || !isAllowedMediaUrl(falBaseUrl)) {
    throw new Error('media.falBaseUrl must be an https URL or a loopback http URL');
  }
  const gatewayBaseUrl = media.gatewayBaseUrl;
  if (gatewayBaseUrl !== undefined && (typeof gatewayBaseUrl !== 'string' || !isAllowedMediaUrl(gatewayBaseUrl))) {
    throw new Error('media.gatewayBaseUrl must be an https URL or a loopback http URL');
  }

  const models = {};
  for (const kind of KINDS) {
    const entry = media.models?.[kind] ?? {};
    const path = `media.models.${kind}`;
    const fallbacks = entry.fallbacks ?? [];
    if (!Array.isArray(fallbacks)) throw new Error(`${path}.fallbacks must be a list`);
    if (entry.command !== undefined) {
      if (!Array.isArray(entry.command) || entry.command.length === 0 || entry.command.some((part) => typeof part !== 'string' || part === '')) {
        throw new Error(`${path}.command must be a non-empty list of strings: the executable, then its arguments`);
      }
    }
    if (entry.fal !== undefined && (typeof entry.fal !== 'string' || entry.fal === '')) {
      throw new Error(`${path}.fal must be the fal model id`);
    }
    if (entry.gateway !== undefined && (typeof entry.gateway !== 'string' || entry.gateway === '')) {
      throw new Error(`${path}.gateway must be the gateway model id`);
    }
    if (entry.letta !== undefined && (typeof entry.letta !== 'string' || entry.letta === '')) {
      throw new Error(`${path}.letta must be the Letta model id`);
    }
    const retries = entry.retries ?? 0;
    if (!Number.isInteger(retries) || retries < 0 || retries > MAX_RETRIES) {
      throw new Error(`${path}.retries must be an integer from 0 to ${MAX_RETRIES}`);
    }
    models[kind] = {
      primary: providerName(entry.primary, `${path}.primary`),
      fallbacks: fallbacks.map((name) => providerName(name, `${path}.fallbacks`)),
      timeoutMs: positiveNumber(entry.timeoutMs, `${path}.timeoutMs`),
      retries,
      fal: entry.fal,
      gateway: entry.gateway,
      command: entry.command,
      letta: entry.letta,
    };
  }

  return {
    maxBytes: maxMb === undefined ? DEFAULT_MAX_BYTES : maxMb * MIB,
    falBaseUrl: falBaseUrl.replace(/\/+$/, ''),
    gatewayBaseUrl: gatewayBaseUrl?.replace(/\/+$/, ''),
    models,
  };
}

/** The time one attempt may take. Music is never allowed less than MUSIC_MIN_TIMEOUT_MS. */
export function timeoutFor(kind, config) {
  const timeout = config.models[kind].timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return kind === 'music' ? Math.max(timeout, MUSIC_MIN_TIMEOUT_MS) : timeout;
}

function falKeyOf(env) {
  return (env.FAL_KEY ?? '').trim();
}

/** An error a retry may recover from: a network failure, a timed-out request, HTTP 408, 429 or 5xx. */
function transientError(message) {
  return Object.assign(new Error(message), { transient: true });
}

/**
 * A non-2xx reply, classified by media-request.mjs (`retryable` for a start, `paid`, retryAfterMs). `transient` marks a status
 * that a status poll or a download may repeat: 408, 429 and every 5xx. The text is the provider's own error, whole:
 * providerMessage removes the key before it cuts the message.
 */
function httpError(what, response, text, retryable = response.status === 429) {
  const failed = statusFailure(`${what} failed (${response.status})${text ? `: ${text}` : ''}`, response);
  return Object.assign(failed, { retryable, transient: response.status === 408 || response.status === 429 || response.status >= 500 });
}

/** The window of a start request: the time left in its attempt, and never less than one request window. */
function startWindowMs(deadline) {
  return deadline === undefined ? REQUEST_TIMEOUT_MS : Math.max(REQUEST_TIMEOUT_MS, deadline - Date.now());
}

/**
 * One request to fal answered with a 2xx response. The key goes only to `base`, the media.falBaseUrl the job started on: a URL on
 * any other origin, or plain http off it, is refused before a request is made. A network failure, a timeout or a non-2xx reply throws.
 */
async function falFetch(url, key, { base, method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS, signal }) {
  if (!sameOrigin(url, base)) throw new Error('fal URL is not on media.falBaseUrl: the key is not sent');
  let response;
  try {
    response = await fetch(url, {
      method,
      // A start (POST) does not follow a redirect: a 3xx reply ends the job (media-request.mjs).
      redirect: method === 'POST' ? 'manual' : 'follow',
      headers: { authorization: `Key ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body,
      signal: requestSignal(signal, timeoutMs),
    });
  } catch (error) {
    const message = `fal request failed (${error?.cause?.code ?? error?.name ?? 'network error'})`;
    throw Object.assign(transportFailure(message, error), { transient: true });
  }
  if (!response.ok) throw httpError('fal request', response, await response.text().catch(() => ''));
  return response;
}

/** A fal request whose reply is JSON. A body cut short by the network is transient; a body that is not JSON is not. */
async function falJson(url, key, options) {
  const response = await falFetch(url, key, options);
  let text;
  try {
    text = await response.text();
  } catch {
    // The provider answered 2xx, so a job may exist.
    throw Object.assign(transientError('fal reply was cut short'), { paid: true });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('fal returned a reply that is not JSON'), { paid: true });
  }
}

const falAdapter = {
  name: 'fal',
  available(kind, config, env) {
    return falKeyOf(env) !== '' && Boolean(config.models[kind].fal);
  },
  async start({ kind, prompt, options = {}, config, env, deadline, signal }) {
    const model = config.models[kind].fal;
    if (!model) throw new Error(`fal has no model for ${kind}: set media.models.${kind}.fal`);
    // An option the request did not set is left out of the body.
    const body = JSON.stringify({
      prompt,
      duration: options.duration,
      resolution: options.resolution,
      aspect_ratio: options.aspectRatio,
    });
    // The start is paid, so it waits for the attempt's window.
    const base = config.falBaseUrl;
    const reply = await falJson(`${base}/${model}`, falKeyOf(env), {
      base,
      method: 'POST',
      body,
      timeoutMs: startWindowMs(deadline),
      signal,
    });
    if (typeof reply?.status_url !== 'string' || typeof reply?.response_url !== 'string') {
      throw Object.assign(new Error('fal reply has no status_url or response_url'), { paid: true });
    }
    const cancelUrl = typeof reply.cancel_url === 'string' ? reply.cancel_url : null;
    // The job exists by now, so a refusal ends the attempt without a retry. Later requests send the key to these URLs.
    for (const url of [reply.status_url, reply.response_url, cancelUrl]) {
      if (url !== null && !sameOrigin(url, base)) {
        // The request runs at fal: it is cancelled through cancel_url when that is on the trusted origin. A failed cancel is not
        // reported; the refusal below stays the attempt's error.
        if (cancelUrl !== null && sameOrigin(cancelUrl, base)) {
          await falAdapter.cancel({ base, cancelUrl }, { env }).catch(() => {});
        }
        throw Object.assign(new Error('fal reply names a URL off media.falBaseUrl: the key is not sent to it'), { paid: true });
      }
    }
    return { base, statusUrl: reply.status_url, responseUrl: reply.response_url, cancelUrl };
  },
  async poll(handle, { env, signal }) {
    const reply = await falJson(handle.statusUrl, falKeyOf(env), { base: handle.base, signal });
    if (reply.status === 'COMPLETED') return { state: 'done' };
    if (reply.status === 'IN_QUEUE' || reply.status === 'IN_PROGRESS') return { state: 'running' };
    return { state: 'failed', error: `fal status ${String(reply.status)}` };
  },
  async download(handle, { env, kind, config, signal }) {
    const output = await falJson(handle.responseUrl, falKeyOf(env), { base: handle.base, signal });
    const url = kind === 'video' ? output?.video?.url : (output?.audio?.url ?? output?.audio_file?.url);
    if (typeof url !== 'string') throw new Error('fal output has no media URL');
    return { url, trustedBase: config.falBaseUrl };
  },
  async cancel(handle, { env }) {
    if (!handle.cancelUrl) throw new Error('fal reply has no cancel_url: the request cannot be cancelled');
    await falFetch(handle.cancelUrl, falKeyOf(env), { base: handle.base, method: 'PUT', timeoutMs: CANCEL_TIMEOUT_MS });
  },
};

function videoPath(id) {
  return `videos/${encodeURIComponent(id)}`;
}

/**
 * One request to a media gateway. A non-2xx reply throws with the status only. The gateway needs no key: it is a local or
 * operator-configured endpoint. The request shapes (videos/generations, videos/{id}, the retry and cancel behaviour) follow
 * claude-code-router fusion/video-generation.md (MIT). No text is copied from it. The reply field names are not verified
 * against a live gateway.
 */
async function gatewayRequest(base, method, path, { body, timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}) {
  const response = await sendRequest(`${base}/${path}`, {
    method,
    // A start (POST) does not follow a redirect: a 3xx reply ends the job (media-request.mjs).
    redirect: method === 'POST' ? 'manual' : 'follow',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: requestSignal(signal, timeoutMs),
  });
  // The idempotency key makes a repeated start safe, so a 5xx start may be sent again too. It stays `paid`: when the
  // retries are spent, no other provider runs.
  const retryable = response.status === 429 || response.status >= 500;
  if (!response.ok) throw httpError('gateway request', response, '', retryable);
  if (method === 'DELETE') return {};
  try {
    return await response.json();
  } catch (error) {
    // A whole reply that is not JSON ends the attempt. A body cut off on the way (a reset connection, the request timeout) is a
    // transient error like a dropped reply: the poll or the download repeats it.
    if (error instanceof SyntaxError) throw Object.assign(new Error('gateway returned a reply that is not JSON'), { paid: true });
    throw Object.assign(new Error(`media reply was cut off: ${error?.name ?? 'error'}`), { transient: true, paid: true });
  }
}

const gatewayAdapter = {
  name: 'gateway',
  available(kind, config) {
    return config.gatewayBaseUrl !== undefined && config.models[kind].gateway !== undefined;
  },
  async start({ kind, prompt, idempotencyKey, config, deadline, signal }) {
    const model = config.models[kind].gateway;
    if (!model) throw new Error(`gateway has no model for ${kind}: set media.models.${kind}.gateway`);
    const reply = await gatewayRequest(config.gatewayBaseUrl, 'POST', 'videos/generations', {
      body: { model, prompt, idempotency_key: idempotencyKey },
      timeoutMs: startWindowMs(deadline),
      signal,
    });
    if (typeof reply?.id !== 'string' || reply.id === '') {
      throw Object.assign(new Error('gateway reply has no id'), { paid: true });
    }
    return { base: config.gatewayBaseUrl, id: reply.id };
  },
  async poll(handle, { signal } = {}) {
    const reply = await gatewayRequest(handle.base, 'GET', videoPath(handle.id), { signal });
    if (reply.status === 'completed') return { state: 'done' };
    if (reply.status === 'failed' || reply.status === 'cancelled') {
      return { state: 'failed', error: `gateway status ${reply.status}` };
    }
    return { state: 'running' };
  },
  async download(handle, { signal } = {}) {
    const reply = await gatewayRequest(handle.base, 'GET', videoPath(handle.id), { signal });
    if (typeof reply.url !== 'string') throw new Error('gateway output has no media URL');
    return { url: reply.url, trustedBase: handle.base };
  },
  async cancel(handle) {
    await gatewayRequest(handle.base, 'DELETE', videoPath(handle.id), { timeoutMs: CANCEL_TIMEOUT_MS });
  },
};

function excerpt(text) {
  return text.trim().slice(0, ERROR_EXCERPT_CHARS);
}

/** What an attempt records about its error: the message cut to the excerpt length, with the fal and Letta keys replaced. */
export function providerMessage(error, env) {
  let text = String(error?.message ?? '');
  for (const key of [falKeyOf(env), (env.LETTA_API_KEY ?? '').trim()]) {
    if (key !== '') text = text.split(key).join('[redacted]');
  }
  return excerpt(text);
}

const commandAdapter = {
  name: 'command',
  available(kind, config) {
    return Array.isArray(config.models[kind].command);
  },
  async start({ kind, prompt, options = {}, config, env }) {
    const argv = config.models[kind].command;
    if (!argv) throw new Error(`command has no executable for ${kind}: set media.models.${kind}.command`);
    const [file, ...args] = argv;
    const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const handle = { child, stdout: '', stderr: '', exit: null };
    child.stdout.on('data', (chunk) => {
      if (handle.stdout.length < COMMAND_OUTPUT_LIMIT) handle.stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (handle.stderr.length < COMMAND_OUTPUT_LIMIT) handle.stderr += chunk;
    });
    // An error before the spawn event is a start failure, and the await below reports it. Later errors (a failed kill) have
    // no caller: the listener only keeps them from ending the worker.
    child.on('error', () => {});
    child.on('close', (code) => {
      handle.exit = { code };
    });
    try {
      await once(child, 'spawn');
    } catch (error) {
      // The program did not start (ENOENT, EACCES): no request was made, so the job may go on to the next provider.
      throw new Error(`command could not start (${error.code ?? 'error'})`);
    }
    child.stdin.on('error', () => {});
    const request = Object.keys(options).length > 0 ? { kind, prompt, options } : { kind, prompt };
    child.stdin.end(JSON.stringify(request));
    return handle;
  },
  async poll(handle) {
    if (!handle.exit) return { state: 'running' };
    if (handle.exit.code === 0) return { state: 'done' };
    // Not cut here: providerMessage replaces the fal key first and cuts the message to the excerpt after.
    return { state: 'failed', error: `command exit ${handle.exit.code}: ${handle.stderr}` };
  },
  async download(handle) {
    let parsed;
    try {
      parsed = JSON.parse(handle.stdout);
    } catch {
      throw new Error('command output is not JSON');
    }
    if (typeof parsed.path !== 'string' || !isAbsolute(parsed.path)) throw new Error('command output has no absolute path');
    return { file: parsed.path };
  },
  cancel(handle) {
    if (!handle.exit) handle.child.kill('SIGKILL');
  },
};

export const ADAPTERS = { fal: falAdapter, command: commandAdapter, gateway: gatewayAdapter, letta: lettaVideoAdapter };

/**
 * The providers to try, in order: the requested one (the tool's model argument), then the provider OMC_VIDEO_PROVIDER names
 * (video only), then the configured primary, then the fallbacks. With none of those set, every available adapter in
 * PROVIDER_NAMES order.
 */
export function providerChain(kind, config, env, requested) {
  const entry = config.models[kind];
  const switched = kind === 'video' ? videoProviderSwitch(env) : undefined;
  const named = [requested, switched, entry.primary, ...entry.fallbacks].filter((name) => name !== undefined);
  const chain = named.length > 0 ? named : PROVIDER_NAMES.filter((name) => ADAPTERS[name].available(kind, config, env));
  return [...new Set(chain)];
}

/** The error of an output over the limit. `location` is the URL or the file where the output is, so the job can name it. */
function tooLarge(location, limitBytes) {
  const error = new Error('The media output is larger than the configured limit.');
  error.code = 'too_large';
  error.oversized = { location, limitBytes };
  return error;
}

/**
 * The MIME type and the file extension of an output: the declared Content-Type when there is one, else the type of the
 * file name's extension, else application/octet-stream. The extension comes from the known type, else from the name.
 */
function fileTypeOf(contentType, name) {
  const declared = (contentType ?? '').split(';')[0].trim().toLowerCase();
  const nameExt = extname(name ?? '').slice(1).toLowerCase();
  const mimeType =
    declared || Object.keys(EXTENSIONS).find((type) => EXTENSIONS[type] === nameExt) || 'application/octet-stream';
  const ext = EXTENSIONS[mimeType] ?? (/^[a-z0-9]{1,5}$/.test(nameExt) ? nameExt : 'bin');
  return { mimeType, ext };
}

/**
 * A URL output is fetched when the adapter's own origin serves it (the fal or gateway base the operator configured). Any other
 * output must be an https URL that validateUrlForSSRF (src/utils/ssrf-guard.ts) accepts, and whose host name resolves only to
 * public addresses (isPublicHost). validateUrlForSSRF reads the name alone, so the resolution is checked here as well. Both
 * checks run for the output and for every redirect target. The name check is loaded from dist/ when a download needs it; a
 * missing build fails the download with ssrf_guard_missing. dist/ exports no address check, so the one in src/utils/ssrf-guard.ts
 * (validatePublicHttpUrl) is repeated below. fetch resolves the name again when it connects: a name that answers differently
 * then is not caught here.
 */
async function isDownloadAllowed(url, trustedBase) {
  if (trustedBase !== undefined && sameOrigin(url, trustedBase)) return true;
  if (!isAllowedMediaUrl(url) || new URL(url).protocol !== 'https:') return false;
  const { validateUrlForSSRF } = await loadSsrfGuard();
  if (!validateUrlForSSRF(url).allowed) return false;
  return isPublicHost(new URL(url).hostname);
}

// Non-public IPv4 blocks of src/utils/ssrf-guard.ts (NON_PUBLIC_IPV4_RANGES), as [first address, size].
const NON_PUBLIC_IPV4_RANGES = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
].map(([network, prefix]) => [ipv4Value(network), 2 ** (32 - prefix)]);
const DNS_LOOKUP_TIMEOUT_MS = 5_000;

function ipv4Value(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

/** The eight 16-bit groups of an IPv6 address that isIP accepted, or null. An embedded dotted IPv4 tail becomes two groups. */
function ipv6Groups(address) {
  let text = address.toLowerCase();
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (tail) {
    const value = ipv4Value(tail[1]);
    text = `${text.slice(0, text.length - tail[1].length)}${Math.floor(value / 65536).toString(16)}:${(value % 65536).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0) return null;
  const groups = [...head, ...new Array(fill).fill('0'), ...rest].map((part) => Number.parseInt(part, 16));
  return groups.length === 8 && groups.every(Number.isInteger) ? groups : null;
}

/**
 * IPv6 is public only inside 2000::/3 and outside 6to4 (2002::/16), Teredo (2001::/32), 2001:db8::/32 and 3fff::/20 (the
 * last two are documentation). That refuses every address that embeds an IPv4 one, mapped or compatible, as the TypeScript check does.
 */
function isPublicIpv6(groups) {
  if (groups[0] >> 13 !== 1) return false;
  if (groups[0] === 0x2002 || (groups[0] === 0x3fff && groups[1] >> 12 === 0)) return false;
  return !(groups[0] === 0x2001 && (groups[1] === 0 || groups[1] === 0x0db8));
}

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Value(address);
    return !NON_PUBLIC_IPV4_RANGES.some(([base, size]) => value >= base && value < base + size);
  }
  const groups = family === 6 ? ipv6Groups(address) : null;
  return groups !== null && isPublicIpv6(groups);
}

/**
 * True when every address the host name resolves to is public. A failed lookup and a lookup over DNS_LOOKUP_TIMEOUT_MS are
 * transient: the caller retries them. An empty answer and an address that is not public are refused (false).
 */
async function isPublicHost(hostname) {
  const name = hostname.replace(/^\[(.*)\]$/, '$1');
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('lookup timed out')), DNS_LOOKUP_TIMEOUT_MS);
  });
  let records;
  try {
    records = await Promise.race([lookup(name, { all: true, verbatim: true }), timedOut]);
  } catch (error) {
    throw transientError(`name lookup failed (${error?.code ?? error?.message ?? 'lookup error'})`);
  } finally {
    clearTimeout(timer);
  }
  return records.length > 0 && records.every((record) => isPublicAddress(record.address));
}

async function loadSsrfGuard() {
  try {
    return await import(SSRF_GUARD_URL);
  } catch {
    throw Object.assign(new Error('The SSRF guard is not built: run npm run build.'), { code: 'ssrf_guard_missing' });
  }
}

/**
 * Writes the output under `destBase` plus its extension. A URL is fetched and a local file is copied; either one is refused
 * above `maxBytes` with code too_large, and then no file is left. The write is atomic (temp, rename). Returns the path with
 * the MIME type, the size and the SHA-256 of the saved bytes. A redirect is followed by hand: every target passes the same check
 * as the first URL, up to MAX_REDIRECTS hops. Each request of a URL download gets the time left until `deadline`, and an abort
 * of `signal` stops it; a network failure is transient.
 */
export async function saveDownload(download, destBase, maxBytes, deadline = Date.now() + DEFAULT_TIMEOUT_MS, signal) {
  mkdirSync(dirname(destBase), { recursive: true });
  let bytes;
  let fileType;
  if (download.file) {
    if (statSync(download.file).size > maxBytes) throw tooLarge(download.file, maxBytes);
    bytes = readFileSync(download.file);
    fileType = fileTypeOf(undefined, download.file);
  } else {
    let url = download.url;
    let response;
    for (let redirects = 0; ; redirects += 1) {
      if (!(await isDownloadAllowed(url, download.trustedBase))) {
        throw new Error('The output URL is not allowed.');
      }
      // The provider's headers go only to its own origin, so the key never reaches another host, also after a redirect.
      const sendHeaders =
        download.headers !== undefined && download.trustedBase !== undefined && sameOrigin(url, download.trustedBase);
      try {
        response = await fetch(url, {
          redirect: 'manual',
          signal: requestSignal(signal, Math.max(1, Math.ceil(deadline - Date.now()))),
          ...(sendHeaders ? { headers: download.headers } : {}),
        });
      } catch (error) {
        throw transientError(`download failed (${error?.cause?.code ?? error?.name ?? 'network error'})`);
      }
      const location = response.headers.get('location');
      if (response.status < 300 || response.status > 399 || location === null) break;
      await response.body?.cancel().catch(() => undefined);
      if (redirects === MAX_REDIRECTS) throw new Error('The output URL redirects too often.');
      url = new URL(location, url).href;
    }
    if (!response.ok) throw httpError('download', response, '');
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge(download.url, maxBytes);
    }
    const chunks = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          throw transientError('download was cut short');
        }
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge(download.url, maxBytes);
        }
        chunks.push(chunk.value);
      }
    }
    bytes = Buffer.concat(chunks);
    fileType = fileTypeOf(response.headers.get('content-type'), new URL(url).pathname);
  }
  const dest = `${destBase}.${fileType.ext}`;
  const temp = `${dest}.${process.pid}.${randomUUID()}.part`;
  writeFileSync(temp, bytes, { mode: 0o600 });
  try {
    renameSync(temp, dest);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  return {
    path: dest,
    mimeType: fileType.mimeType,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}
