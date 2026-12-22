// Providers of the background media tools. An adapter has the interface { available, start, poll, download, cancel? }:
// start sends the request and returns a handle, poll reports 'running', 'done' or 'failed', download returns where the
// output is (a URL to fetch or a local file), and cancel stops a running request. Three adapters are built in: fal (the public
// queue protocol: POST <base>/<model>, then status_url and response_url), gateway (a local or configured media gateway:
// POST videos/generations, GET and DELETE videos/{id}, with the job's idempotency key on the start request) and command (a
// configured executable that gets the request as JSON on stdin and prints {"path": "<absolute file>"} on stdout) and letta
// (Letta Cloud video, used only with OMC_VIDEO_PROVIDER=letta; see media-letta.mjs). None of them runs through a shell.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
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
// One HTTP request (a start, a poll or a download) may take this long, so a stalled connection cannot hang the worker.
const HTTP_REQUEST_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;
export const MUSIC_MIN_TIMEOUT_MS = 120_000;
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

// The abort signal of one HTTP request: the request timeout, and the caller's signal when there is one.
function requestSignal(signal) {
  const timeout = AbortSignal.timeout(HTTP_REQUEST_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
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

/**
 * One fal queue request. A failure is classified by media-request.mjs: a non-2xx status, a refused connection or a reply that
 * is not JSON. The message never carries the key.
 */
async function falRequest(url, key, body, signal) {
  if (!isAllowedMediaUrl(url)) throw new Error('fal returned a URL that is not allowed');
  let response;
  try {
    response = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      // A start (POST) does not follow a redirect: a 3xx reply ends the job (media-request.mjs).
      redirect: body === undefined ? 'follow' : 'manual',
      headers: { authorization: `Key ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body,
      signal: requestSignal(signal),
    });
  } catch (error) {
    throw transportFailure('fal request failed: no reply', error);
  }
  if (!response.ok) throw statusFailure(`fal request failed (${response.status})`, response);
  try {
    return await response.json();
  } catch {
    // A 2xx reply that is not JSON: the provider answered, so the job may exist.
    throw Object.assign(new Error('fal returned a reply that is not JSON'), { paid: true });
  }
}

const falAdapter = {
  name: 'fal',
  available(kind, config, env) {
    return falKeyOf(env) !== '' && Boolean(config.models[kind].fal);
  },
  async start({ kind, prompt, config, env, signal }) {
    const model = config.models[kind].fal;
    if (!model) throw new Error(`fal has no model for ${kind}: set media.models.${kind}.fal`);
    const reply = await falRequest(`${config.falBaseUrl}/${model}`, falKeyOf(env), JSON.stringify({ prompt }), signal);
    if (typeof reply?.status_url !== 'string' || typeof reply?.response_url !== 'string') {
      throw Object.assign(new Error('fal reply has no status_url or response_url'), { paid: true });
    }
    return { statusUrl: reply.status_url, responseUrl: reply.response_url };
  },
  async poll(handle, { env, signal }) {
    const reply = await falRequest(handle.statusUrl, falKeyOf(env), undefined, signal);
    if (reply.status === 'COMPLETED') return { state: 'done' };
    if (reply.status === 'IN_QUEUE' || reply.status === 'IN_PROGRESS') return { state: 'running' };
    return { state: 'failed', error: `fal status ${String(reply.status)}` };
  },
  async download(handle, { env, kind, config, signal }) {
    const output = await falRequest(handle.responseUrl, falKeyOf(env), undefined, signal);
    const url = kind === 'video' ? output?.video?.url : (output?.audio?.url ?? output?.audio_file?.url);
    if (typeof url !== 'string') throw new Error('fal output has no media URL');
    return { url, trustedBase: config.falBaseUrl };
  },
  cancel() {},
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
async function gatewayRequest(base, method, path, body, signal) {
  let response;
  try {
    response = await fetch(`${base}/${path}`, {
      method,
      // A start (POST) does not follow a redirect: a 3xx reply ends the job (media-request.mjs).
      redirect: method === 'POST' ? 'manual' : 'follow',
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: requestSignal(signal),
    });
  } catch (error) {
    throw transportFailure('gateway request failed: no reply', error);
  }
  if (!response.ok) throw statusFailure(`gateway request failed (${response.status})`, response);
  if (method === 'DELETE') return {};
  try {
    return await response.json();
  } catch {
    // A 2xx reply that is not JSON: the provider answered, so the job may exist.
    throw Object.assign(new Error('gateway returned a reply that is not JSON'), { paid: true });
  }
}

const gatewayAdapter = {
  name: 'gateway',
  available(kind, config) {
    return config.gatewayBaseUrl !== undefined && config.models[kind].gateway !== undefined;
  },
  async start({ kind, prompt, idempotencyKey, config, signal }) {
    const model = config.models[kind].gateway;
    if (!model) throw new Error(`gateway has no model for ${kind}: set media.models.${kind}.gateway`);
    // gatewayRequest classifies a failed POST: a 5xx may have created the video, a refusal did not.
    const reply = await gatewayRequest(
      config.gatewayBaseUrl,
      'POST',
      'videos/generations',
      { model, prompt, idempotency_key: idempotencyKey },
      signal,
    );
    if (typeof reply?.id !== 'string' || reply.id === '') {
      throw Object.assign(new Error('gateway reply has no id'), { paid: true });
    }
    return { base: config.gatewayBaseUrl, id: reply.id };
  },
  async poll(handle, { signal } = {}) {
    const reply = await gatewayRequest(handle.base, 'GET', videoPath(handle.id), undefined, signal);
    if (reply.status === 'completed') return { state: 'done' };
    if (reply.status === 'failed' || reply.status === 'cancelled') {
      return { state: 'failed', error: `gateway status ${reply.status}` };
    }
    return { state: 'running' };
  },
  async download(handle, { signal } = {}) {
    const reply = await gatewayRequest(handle.base, 'GET', videoPath(handle.id), undefined, signal);
    if (typeof reply.url !== 'string') throw new Error('gateway output has no media URL');
    return { url: reply.url, trustedBase: handle.base };
  },
  async cancel(handle) {
    await gatewayRequest(handle.base, 'DELETE', videoPath(handle.id));
  },
};

function excerpt(text) {
  return text.trim().slice(0, ERROR_EXCERPT_CHARS);
}

const commandAdapter = {
  name: 'command',
  available(kind, config) {
    return Array.isArray(config.models[kind].command);
  },
  async start({ kind, prompt, config, env }) {
    const argv = config.models[kind].command;
    if (!argv) throw new Error(`command has no executable for ${kind}: set media.models.${kind}.command`);
    const [file, ...args] = argv;
    const child = spawn(file, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const handle = { child, stdout: '', stderr: '', exit: null };
    child.stdout.on('data', (chunk) => {
      if (handle.stdout.length < COMMAND_OUTPUT_LIMIT) handle.stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (handle.stderr.length < ERROR_EXCERPT_CHARS) handle.stderr += chunk;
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
    child.stdin.end(JSON.stringify({ kind, prompt }));
    return handle;
  },
  async poll(handle) {
    if (!handle.exit) return { state: 'running' };
    if (handle.exit.code === 0) return { state: 'done' };
    return { state: 'failed', error: `command exit ${handle.exit.code}: ${excerpt(handle.stderr)}` };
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

function tooLarge() {
  const error = new Error('The media output is larger than the configured limit.');
  error.code = 'too_large';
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
 * output must be an https URL that validateUrlForSSRF (src/utils/ssrf-guard.ts) accepts. That check reads the host name only and
 * does not resolve it, so a public name that points at a private address passes it. The guard is loaded from dist/ when a
 * download needs it; a missing build fails the download with ssrf_guard_missing.
 */
async function isDownloadAllowed(url, trustedBase) {
  if (trustedBase !== undefined && sameOrigin(url, trustedBase)) return true;
  if (!isAllowedMediaUrl(url) || new URL(url).protocol !== 'https:') return false;
  const { validateUrlForSSRF } = await loadSsrfGuard();
  return validateUrlForSSRF(url).allowed;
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
 * as the first URL, up to MAX_REDIRECTS hops. An abort of `signal` stops the request.
 */
export async function saveDownload(download, destBase, maxBytes, signal) {
  mkdirSync(dirname(destBase), { recursive: true });
  let bytes;
  let fileType;
  if (download.file) {
    if (statSync(download.file).size > maxBytes) throw tooLarge();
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
      response = await fetch(url, {
        redirect: 'manual',
        signal: requestSignal(signal),
        ...(sendHeaders ? { headers: download.headers } : {}),
      });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status > 399 || location === null) break;
      await response.body?.cancel().catch(() => undefined);
      if (redirects === MAX_REDIRECTS) throw new Error('The output URL redirects too often.');
      url = new URL(location, url).href;
    }
    if (!response.ok) throw new Error(`download failed (${response.status})`);
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw tooLarge();
    }
    const chunks = [];
    let total = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw tooLarge();
        }
        chunks.push(value);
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
