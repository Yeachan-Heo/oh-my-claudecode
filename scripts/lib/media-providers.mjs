// Providers of the background media tools. An adapter has the interface { available, start, poll, download, cancel? }:
// start sends the request and returns a handle, poll reports 'running', 'done' or 'failed', download returns where the
// output is (a URL to fetch or a local file), and cancel stops a running request (it may throw; the worker records that).
// A fal API request has its own window (REQUEST_TIMEOUT_MS), not cut to the attempt's remaining time; the start gets the
// attempt's window instead, as it is paid and never retried. The worker decides a timeout after each reply, so a reply that
// arrives late is still used. Two adapters are built in: fal (the public
// queue protocol: POST <base>/<model>, then status_url and response_url) and command (a configured executable that gets the
// request as JSON on stdin and prints {"path": "<absolute file>"} on stdout). Neither runs through a shell.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, extname, isAbsolute, join } from 'node:path';
import { getClaudeConfigDir } from './config-dir.mjs';

const MIB = 1024 * 1024;
const CONFIG_FILE_NAME = '.omc-config.json';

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
export const PROVIDER_NAMES = ['fal', 'command'];

const KINDS = ['video', 'music'];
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
  if (!PROVIDER_NAMES.includes(value)) throw new Error(`${path} "${value}" is not a provider: use fal or command`);
  return value;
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
    models[kind] = {
      primary: providerName(entry.primary, `${path}.primary`),
      fallbacks: fallbacks.map((name) => providerName(name, `${path}.fallbacks`)),
      timeoutMs: positiveNumber(entry.timeoutMs, `${path}.timeoutMs`),
      fal: entry.fal,
      command: entry.command,
    };
  }

  return {
    maxBytes: maxMb === undefined ? DEFAULT_MAX_BYTES : maxMb * MIB,
    falBaseUrl: falBaseUrl.replace(/\/+$/, ''),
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

/** An error a retry may recover from: a network failure, a timed-out request, HTTP 429 or 5xx. Only a poll or a download is retried. */
function transientError(message) {
  return Object.assign(new Error(message), { transient: true });
}

/** A non-2xx reply. Only 429 and 5xx are transient. The text is the provider's own error, whole: providerMessage removes the key before it cuts the message. */
function httpError(what, response, text) {
  const transient = response.status === 429 || response.status >= 500;
  return Object.assign(new Error(`${what} failed (${response.status})${text ? `: ${text}` : ''}`), { transient });
}

/** One request to fal answered with a 2xx response. A network failure, a timeout or a non-2xx reply throws. */
async function falFetch(url, key, { method = 'GET', body, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (!isAllowedMediaUrl(url)) throw new Error('fal returned a URL that is not allowed');
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Key ${key}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw transientError(`fal request failed (${error?.cause?.code ?? error?.name ?? 'network error'})`);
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
    throw transientError('fal reply was cut short');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('fal returned a reply that is not JSON');
  }
}

const falAdapter = {
  name: 'fal',
  available(kind, config, env) {
    return falKeyOf(env) !== '' && Boolean(config.models[kind].fal);
  },
  async start({ kind, prompt, options = {}, config, env, deadline }) {
    const model = config.models[kind].fal;
    if (!model) throw new Error(`fal has no model for ${kind}: set media.models.${kind}.fal`);
    // An option the request did not set is left out of the body.
    const body = JSON.stringify({
      prompt,
      duration: options.duration,
      resolution: options.resolution,
      aspect_ratio: options.aspectRatio,
    });
    // The start is paid and never retried, so it waits for the attempt's window, and never for less than one request window.
    const timeoutMs = deadline === undefined ? REQUEST_TIMEOUT_MS : Math.max(REQUEST_TIMEOUT_MS, deadline - Date.now());
    const reply = await falJson(`${config.falBaseUrl}/${model}`, falKeyOf(env), {
      method: 'POST',
      body,
      timeoutMs,
    });
    if (typeof reply.status_url !== 'string' || typeof reply.response_url !== 'string') {
      throw new Error('fal reply has no status_url or response_url');
    }
    return {
      statusUrl: reply.status_url,
      responseUrl: reply.response_url,
      cancelUrl: typeof reply.cancel_url === 'string' ? reply.cancel_url : null,
    };
  },
  async poll(handle, { env }) {
    const reply = await falJson(handle.statusUrl, falKeyOf(env), {});
    if (reply.status === 'COMPLETED') return { state: 'done' };
    if (reply.status === 'IN_QUEUE' || reply.status === 'IN_PROGRESS') return { state: 'running' };
    return { state: 'failed', error: `fal status ${String(reply.status)}` };
  },
  async download(handle, { env, kind }) {
    const output = await falJson(handle.responseUrl, falKeyOf(env), {});
    const url = kind === 'video' ? output?.video?.url : (output?.audio?.url ?? output?.audio_file?.url);
    if (typeof url !== 'string' || !isAllowedMediaUrl(url)) throw new Error('fal output has no media URL');
    return { url };
  },
  async cancel(handle, { env }) {
    if (!handle.cancelUrl) throw new Error('fal reply has no cancel_url: the request cannot be cancelled');
    await falFetch(handle.cancelUrl, falKeyOf(env), { method: 'PUT', timeoutMs: CANCEL_TIMEOUT_MS });
  },
};

function excerpt(text) {
  return text.trim().slice(0, ERROR_EXCERPT_CHARS);
}

/** What an attempt records about its error: the message cut to the excerpt length, with the fal key replaced. */
export function providerMessage(error, env) {
  let text = String(error?.message ?? '');
  const key = falKeyOf(env);
  if (key !== '') text = text.split(key).join('[redacted]');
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
    const handle = { child, stdout: '', stderr: '', exit: null, spawnError: null };
    child.stdout.on('data', (chunk) => {
      if (handle.stdout.length < COMMAND_OUTPUT_LIMIT) handle.stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (handle.stderr.length < COMMAND_OUTPUT_LIMIT) handle.stderr += chunk;
    });
    child.on('error', (error) => {
      handle.spawnError = error;
    });
    child.on('close', (code) => {
      handle.exit = { code };
    });
    child.stdin.on('error', () => {});
    const request = Object.keys(options).length > 0 ? { kind, prompt, options } : { kind, prompt };
    child.stdin.end(JSON.stringify(request));
    return handle;
  },
  async poll(handle) {
    if (handle.spawnError) return { state: 'failed', error: 'command could not start' };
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
    if (!handle.exit && !handle.spawnError) handle.child.kill('SIGKILL');
  },
};

export const ADAPTERS = { fal: falAdapter, command: commandAdapter };

/**
 * The providers to try, in order: the requested one (the tool's model argument), then the configured primary, then the
 * fallbacks. With none of those set, every available adapter in PROVIDER_NAMES order.
 */
export function providerChain(kind, config, env, requested) {
  const entry = config.models[kind];
  const named = [requested, entry.primary, ...entry.fallbacks].filter((name) => name !== undefined);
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

function extensionOf(contentType, name) {
  const type = (contentType ?? '').split(';')[0].trim().toLowerCase();
  if (EXTENSIONS[type]) return EXTENSIONS[type];
  const ext = extname(name ?? '').slice(1).toLowerCase();
  return /^[a-z0-9]{1,5}$/.test(ext) ? ext : 'bin';
}

/**
 * Writes the output under `destBase` plus its extension and returns the path. A URL is fetched and a local file is copied;
 * either one is refused above `maxBytes` with code too_large, and then no file is left. The write is atomic (temp, rename).
 * Each request of a URL download gets the time left until `deadline`; a network failure is transient.
 */
export async function saveDownload(download, destBase, maxBytes, deadline = Date.now() + DEFAULT_TIMEOUT_MS) {
  mkdirSync(dirname(destBase), { recursive: true });
  let bytes;
  let ext;
  if (download.file) {
    if (statSync(download.file).size > maxBytes) throw tooLarge(download.file, maxBytes);
    bytes = readFileSync(download.file);
    ext = extensionOf(undefined, download.file);
  } else {
    if (!isAllowedMediaUrl(download.url)) throw new Error('The output URL is not allowed.');
    let response;
    try {
      response = await fetch(download.url, { signal: AbortSignal.timeout(Math.max(1, Math.ceil(deadline - Date.now()))) });
    } catch (error) {
      throw transientError(`download failed (${error?.cause?.code ?? error?.name ?? 'network error'})`);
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
    ext = extensionOf(response.headers.get('content-type'), new URL(download.url).pathname);
  }
  const dest = `${destBase}.${ext}`;
  const temp = `${dest}.${process.pid}.${randomUUID()}.part`;
  writeFileSync(temp, bytes, { mode: 0o600 });
  try {
    renameSync(temp, dest);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  return dest;
}
