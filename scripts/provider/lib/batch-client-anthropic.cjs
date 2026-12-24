'use strict';
// Anthropic Message Batches wire of the batch engine. Requests travel in the create body, so no file is uploaded.
// The engine names an item request <item>#<attempt>; this wire sends <item>__<attempt>, because a Message Batches
// custom_id is limited to [a-zA-Z0-9_-] and 64 characters. The request, status and result fields follow the
// Message Batches reference. The list endpoint's paging fields are not checked against a live account.
//
// Client seam (the engine calls only these): name, defaultBaseUrl, defaultKeyEnv, customIdMax, customIdOf(engineId),
// submit, status, results, list, probe, cancel. Every call throws WireError. `definite` is true when nothing was created:
// a 4xx answer, a 529 (overloaded) answer, or a connection that failed before the request was processed (name resolution,
// a refused connection, a TLS certificate error, a redirect answer). A resubmission is then safe. `status` is the HTTP
// status of an answer that was an HTTP error (null otherwise), so the engine can tell a 5xx answer from a dropped connection.
// Reads (status, list, probe, results) retry transient failures (429, 5xx, a dropped connection, a body that stops) inside
// the wire; creates and cancels are never retried here. The results URL is built from the endpoint and the batch id: the answer's
// results_url is only checked for presence, so the key never travels to an address the endpoint did not give us.

const { setTimeout: sleep } = require('node:timers/promises');
const { mask } = require('./redact.cjs');

const NAME = 'anthropic-batches';
const DEFAULT_BASE_URL = 'https://api.anthropic.com';
const DEFAULT_KEY_ENV = 'ANTHROPIC_API_KEY';
const API_VERSION = '2023-06-01';
const CUSTOM_ID_MAX = 64;
const TIMEOUT_MS = 60000;
const RESULTS_IDLE_MS = 60000;
const PAGE_LIMIT = 1000;
const MAX_PAGES = 20;
const RETRY_LIMIT = 3;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60000;
const BATCHES = '/v1/messages/batches';
const OUTCOMES = Object.freeze(['errored', 'canceled', 'expired']);
// Connection failures that happen before the request is processed: name resolution, refused connections, TLS certificates.
const REFUSED_CODE_RE = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)/;

class WireError extends Error {
  constructor(message, definite, { transient = false, retryAfterMs = null, status = null } = {}) {
    super(message);
    this.name = 'WireError';
    this.definite = definite;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
    this.status = status;
  }
}

// A failed fetch that the network layer refused before the request was processed. A redirect is refused by `redirect: 'error'`.
function refusedBeforeProcessing(error) {
  if (REFUSED_CODE_RE.test(String(error.cause?.code ?? ''))) return true;
  return /redirect/i.test(String(error.cause?.message ?? ''));
}

// Retry-After in milliseconds, capped; null when the header is absent or is not a number of seconds.
function retryAfterOf(response) {
  const raw = response.headers.get('retry-after');
  const seconds = raw === null ? NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, RETRY_MAX_MS) : null;
}

// Repeats a read that failed on a transient answer, waiting Retry-After or an exponential delay between the tries. A wait
// that would end after the deadline is not started: the failure is thrown at once.
async function retrying(attempt, deadline) {
  for (let tries = 0; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof WireError) || !error.transient || tries >= RETRY_LIMIT) throw error;
      const wait = error.retryAfterMs ?? Math.min(RETRY_BASE_MS * 2 ** tries, RETRY_MAX_MS);
      if (Date.now() + wait >= deadline) {
        // A wait that would end after the deadline is refused: the failure is one the deadline cut short.
        error.atDeadline = true;
        throw error;
      }
      await sleep(wait);
    }
  }
}

// Engine id <item>#<attempt> to the wire form <item>__<attempt>. Items cannot contain "#" (the plan validates ids).
function customIdOf(engineId) {
  const at = engineId.lastIndexOf('#');
  return `${engineId.slice(0, at)}__${engineId.slice(at + 1)}`;
}

// Wire form back to the engine id; the attempt is after the last "__". Returns null for any other shape.
function engineIdOf(wireId) {
  const at = wireId.lastIndexOf('__');
  if (at < 1 || !/^[0-9]+$/.test(wireId.slice(at + 2))) return null;
  return `${wireId.slice(0, at)}#${wireId.slice(at + 2)}`;
}

// Sends one request under `controller`. The caller owns the abort timer and clears it only after the answer body is read, so a
// body that stops is bounded by the same limit as the headers. A failed fetch or an HTTP error answer is a WireError.
async function request(method, url, apiKey, body, controller) {
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'x-api-key': apiKey, 'anthropic-version': API_VERSION, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (error) {
    const refused = refusedBeforeProcessing(error);
    const code = error.cause?.code ?? error.name;
    const message = refused ? `request refused before it was processed (${code})` : `network error (${code}); the request may or may not have been accepted`;
    throw new WireError(message, refused, { transient: !refused });
  }
  if (!response.ok) {
    let detail = '';
    try {
      const failure = await response.json();
      detail = failure?.error?.message ?? failure?.error?.type ?? '';
    } catch {
      detail = '';
    }
    const text = `HTTP ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`;
    // A 4xx answer is a refusal, and so is 529 (overloaded): nothing was created. Any other 5xx leaves the outcome unknown.
    // 429 and 5xx are transient for the reads.
    const transient = response.status === 429 || response.status >= 500;
    const definite = (response.status >= 400 && response.status < 500) || response.status === 529;
    throw new WireError(mask(text), definite, { transient, retryAfterMs: retryAfterOf(response), status: response.status });
  }
  return response;
}

// A body that is not JSON is a refusal of the answer. A body that stops after its answer began is transient: the read is repeated.
async function json(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new WireError('the answer is not JSON', false);
    throw new WireError(`the answer body stopped (${error.name}); read it again`, false, { transient: true });
  }
}

// One attempt at a JSON call: the request, its headers and its body share one limit, the time left before the deadline capped at
// TIMEOUT_MS. Creates and cancels make one attempt; reads go through readJson.
async function call(method, url, apiKey, body, deadline = Infinity) {
  const controller = new AbortController();
  // A call the deadline cuts short is marked atDeadline when its timer fires: the wait reports it as still running, not as a failure.
  const span = deadline - Date.now();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    controller.abort();
  }, Math.max(1, Math.min(TIMEOUT_MS, span)));
  try {
    return await json(await request(method, url, apiKey, body, controller));
  } catch (error) {
    if (fired && span < TIMEOUT_MS && error instanceof WireError) error.atDeadline = true;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// One read of a JSON answer. The request and the body read are repeated together on a transient failure, within the deadline.
function readJson(method, url, apiKey, deadline = Infinity) {
  return retrying(() => call(method, url, apiKey, undefined, deadline), deadline);
}

function paramsOf(request) {
  return {
    model: request.model,
    max_tokens: request.maxTokens,
    ...(request.system === null ? {} : { system: request.system }),
    messages: [{ role: 'user', content: request.text }],
  };
}

// One result line normalized for the engine. Unknown shapes are reported as errored, never as delivered.
function normalize(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    throw new WireError('a results line is not JSON', false);
  }
  const customId = typeof row.custom_id === 'string' ? engineIdOf(row.custom_id) : null;
  const result = row.result ?? {};
  if (result.type === 'succeeded') {
    const message = result.message ?? {};
    const content = Array.isArray(message.content) ? message.content : [];
    return {
      customId,
      status: 'succeeded',
      text: content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join(''),
      stopReason: typeof message.stop_reason === 'string' ? message.stop_reason : null,
      toolUse: content.some((block) => block?.type === 'tool_use'),
      error: null,
    };
  }
  const status = OUTCOMES.includes(result.type) ? result.type : 'errored';
  // An errored result carries the API error envelope: result.error = { type: 'error', error: { type, message }, request_id }.
  // The type (for example invalid_request_error) tells a request that must be fixed from a server failure.
  const apiError = result.error?.error ?? result.error ?? {};
  const detail = [apiError.type, apiError.message].filter((part) => typeof part === 'string' && part !== '').join(': ');
  const error = detail || result.type || 'unknown outcome';
  return { customId, status, text: '', stopReason: null, toolUse: false, error: mask(String(error)).slice(0, 200) };
}

// Creates one batch. requests: [{ customId, model, maxTokens, system, text }]. Returns { remoteId }.
async function submit({ baseUrl, apiKey, requests }) {
  const body = { requests: requests.map((r) => ({ custom_id: customIdOf(r.customId), params: paramsOf(r) })) };
  const batch = await call('POST', `${baseUrl}${BATCHES}`, apiKey, body);
  if (typeof batch?.id !== 'string' || batch.id === '') throw new WireError('the create answer names no batch id', false);
  return { remoteId: batch.id };
}

async function status({ baseUrl, apiKey, remoteId, deadline = Infinity }) {
  const batch = await readJson('GET', `${baseUrl}${BATCHES}/${encodeURIComponent(remoteId)}`, apiKey, deadline);
  return {
    processingStatus: batch.processing_status ?? null,
    requestCounts: batch.request_counts ?? {},
    resultsUrl: batch.results_url ?? null,
    createdAt: batch.created_at ?? null,
  };
}

// Streams the results file line by line. The URL is `<baseUrl>/v1/messages/batches/<id>/results`, so the key only ever goes to
// the endpoint the task was created with. The body is bounded by an idle limit: the timer is re-armed on every chunk, so a
// large file that keeps flowing is not cut, while a stalled connection is. Any failure while reading the body is a WireError.
async function results({ baseUrl, apiKey, remoteId, deadline = Infinity, idleMs = RESULTS_IDLE_MS }) {
  const resultsUrl = `${baseUrl}${BATCHES}/${encodeURIComponent(remoteId)}/results`;
  // Each try has its own controller; the idle timer aborts the controller of the try that is streaming the body.
  let controller = null;
  const response = await retrying(async () => {
    controller = new AbortController();
    // The headers are bounded by the time left before the deadline, at most TIMEOUT_MS; a cut at the deadline is marked atDeadline.
    const span = deadline - Date.now();
    let fired = false;
    const headers = setTimeout(() => {
      fired = true;
      controller.abort();
    }, Math.max(1, Math.min(TIMEOUT_MS, span)));
    try {
      return await request('GET', resultsUrl, apiKey, undefined, controller);
    } catch (error) {
      if (fired && span < TIMEOUT_MS && error instanceof WireError) error.atDeadline = true;
      throw error;
    } finally {
      clearTimeout(headers);
    }
  }, deadline);
  const out = [];
  const decoder = new TextDecoder();
  let pending = '';
  let idle = null;
  // The body's idle timer is capped by the deadline; a stall cut by the deadline is marked atDeadline.
  let cutAtDeadline = false;
  const arm = () => {
    clearTimeout(idle);
    const left = deadline - Date.now();
    const byDeadline = left < idleMs;
    idle = setTimeout(() => {
      cutAtDeadline = byDeadline;
      controller.abort();
    }, Math.max(1, Math.min(idleMs, left)));
  };
  try {
    if (response.body) {
      arm();
      for await (const chunk of response.body) {
        arm();
        pending += decoder.decode(chunk, { stream: true });
        let at = pending.indexOf('\n');
        while (at >= 0) {
          const line = pending.slice(0, at);
          pending = pending.slice(at + 1);
          if (line.trim() !== '') out.push(normalize(line));
          at = pending.indexOf('\n');
        }
      }
    }
    pending += decoder.decode();
    if (pending.trim() !== '') out.push(normalize(pending));
  } catch (error) {
    if (error instanceof WireError) throw error;
    const stopped = new WireError(`results download stopped (${error.name}); collect again`, false);
    if (cutAtDeadline) stopped.atDeadline = true;
    throw stopped;
  } finally {
    clearTimeout(idle);
  }
  return out;
}

// Lists batches, newest first, one page of PAGE_LIMIT at a time. Paging stops at the first page that reaches a batch created
// before notBefore, since every later page is older. Throws when MAX_PAGES do not reach that point, or when a page is empty
// while more follow: a partial list cannot prove a match, and a complete list is the only proof that no batch exists.
async function list({ baseUrl, apiKey, notBefore, deadline = Infinity }) {
  const out = [];
  let afterId = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (afterId !== null) query.set('after_id', afterId);
    const body = await readJson('GET', `${baseUrl}${BATCHES}?${query}`, apiKey, deadline);
    if (!Array.isArray(body?.data)) throw new WireError('the list answer has no data array', false);
    for (const batch of body.data) {
      out.push({ remoteId: batch.id, createdAt: batch.created_at, requestCounts: batch.request_counts ?? {} });
    }
    const oldest = body.data.at(-1);
    if (body.has_more !== true) return out;
    if (oldest === undefined) throw new WireError('the list says more batches follow on an empty page; the list is partial', false);
    if (Date.parse(oldest.created_at) < notBefore) return out;
    afterId = oldest.id;
  }
  throw new WireError(`the list has more than ${MAX_PAGES} pages inside the window; nothing can be matched`, false);
}

// One list call, no billing: verifies the key and the endpoint for `check`.
async function probe({ baseUrl, apiKey, deadline = Infinity }) {
  await readJson('GET', `${baseUrl}${BATCHES}?limit=1`, apiKey, deadline);
}

async function cancel({ baseUrl, apiKey, remoteId }) {
  const batch = await call('POST', `${baseUrl}${BATCHES}/${encodeURIComponent(remoteId)}/cancel`, apiKey, {});
  return { processingStatus: batch.processing_status ?? null };
}

module.exports = {
  name: NAME,
  defaultBaseUrl: DEFAULT_BASE_URL,
  defaultKeyEnv: DEFAULT_KEY_ENV,
  customIdMax: CUSTOM_ID_MAX,
  customIdOf,
  WireError,
  submit,
  status,
  results,
  list,
  probe,
  cancel,
};
