'use strict';
// OpenAI-compatible Batch wire of the batch engine: the requests go up as one JSONL file (POST /files, purpose "batch"),
// one batch is created on that file (POST /batches, endpoint /v1/chat/completions, window 24h), and the output file is
// read back when the batch ends. The shape follows lib/batch-client-anthropic.cjs; the engine seam is the same.
// batch.baseUrl is the API root (for example https://host/v1); the wire appends /files and /batches to it.
// The paths and fields follow the OpenAI Batch reference. They are not checked against a live endpoint of any provider
// that speaks this protocol: a provider that differs fails loudly at the first request, nothing is resubmitted blindly.
//
// The engine calls only the seam: name, defaultBaseUrl, defaultKeyEnv, customIdMax, customIdOf, submit, status,
// results, list, probe, cancel, removeFiles. Every call throws WireError; `definite` is true only when the provider
// refused the request (a 4xx answer), so nothing was created and a resubmission is safe. `inputRef` on a WireError or a
// submit answer names the uploaded input file, so collect can find the batch it created. `matchOnInput` tells the engine
// that a batch is matched only by that file id. The reads (status, list, probe, the start of a results download) retry a
// 429, a 5xx and a dropped connection, as the Anthropic wire does; creates, uploads and cancels are never retried.

const { setTimeout: sleep } = require('node:timers/promises');
const { mask } = require('./redact.cjs');

const NAME = 'openai-compatible';
// No default endpoint or key variable: every provider that speaks this protocol has its own, set in the profile.
const DEFAULT_BASE_URL = null;
const DEFAULT_KEY_ENV = null;
// A conservative bound: the reference gives custom_id no length limit, and the engine's ids are short.
const CUSTOM_ID_MAX = 64;
const ENDPOINT = '/v1/chat/completions';
const TIMEOUT_MS = 60000;
// A results body is bounded by this idle limit between chunks, not by a total time: a large file that keeps flowing is read in full.
const RESULTS_IDLE_MS = 60000;
const RETRY_LIMIT = 3;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 60000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
// Terminal batch statuses. A batch in one of them has ended; it has results only when an output or an error file exists.
const ENDED = Object.freeze(['completed', 'failed', 'expired', 'cancelled']);

class WireError extends Error {
  constructor(message, definite, inputRef = null, { transient = false, retryAfterMs = null, httpStatus = null } = {}) {
    super(message);
    this.name = 'WireError';
    this.definite = definite;
    this.inputRef = inputRef;
    this.transient = transient;
    this.retryAfterMs = retryAfterMs;
    this.httpStatus = httpStatus;
  }
}

// Retry-After in milliseconds, capped; null when the header is absent or is not a number of seconds.
function retryAfterOf(response) {
  const raw = response.headers.get('retry-after');
  const seconds = raw === null ? NaN : Number(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, RETRY_MAX_MS) : null;
}

// Repeats a read that failed on a transient answer, waiting Retry-After or an exponential delay between the tries. A wait
// that would end after the deadline is not started: the failure is thrown at once.
async function retrying(attempt, deadline = Infinity) {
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

// Unix seconds of the provider to an ISO time; null when the field is missing.
function isoOf(seconds) {
  const value = Number(seconds);
  return Number.isFinite(value) ? new Date(value * 1000).toISOString() : null;
}

const fileOf = (id) => (typeof id === 'string' && id !== '' ? id : null);

// The engine id <item>#<attempt> is the custom_id unchanged.
const customIdOf = (engineId) => engineId;

// The signal bounds the request with its headers and its body. A read passes its own signal; any other request is bounded by TIMEOUT_MS.
async function request(method, url, apiKey, { body, multipart, signal = AbortSignal.timeout(TIMEOUT_MS) } = {}) {
  const headers = { authorization: `Bearer ${apiKey}` };
  let payload;
  if (multipart !== undefined) {
    payload = multipart;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: payload,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    throw new WireError(`network error (${error.cause?.code ?? error.name}); the request may or may not have been accepted`, false, null, { transient: true });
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
    // A 4xx answer is a refusal; a 5xx answer or a dropped connection leaves the outcome unknown. 429 and 5xx are transient for the reads.
    const refused = response.status >= 400 && response.status < 500;
    const transient = response.status === 429 || response.status >= 500;
    throw new WireError(mask(text), refused, null, { transient, retryAfterMs: retryAfterOf(response), httpStatus: response.status });
  }
  return response;
}

// A body that is not JSON is a refusal of the answer. A body that stops after its answer began is transient: the read is repeated.
async function json(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error instanceof SyntaxError) throw new WireError('the answer is not JSON', false);
    throw new WireError(`the answer body stopped (${error.name}); read it again`, false, null, { transient: true });
  }
}

// One read of a JSON answer. The request and the body read share one limit, the time left before the deadline capped at TIMEOUT_MS,
// and are repeated together on a transient failure within the deadline.
function readJson(url, apiKey, deadline = Infinity) {
  return retrying(async () => {
    const controller = new AbortController();
    // A read the deadline cuts short is marked atDeadline when its timer fires: the wait reports it as still running, not as a failure.
    const span = deadline - Date.now();
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
      controller.abort();
    }, Math.max(1, Math.min(TIMEOUT_MS, span)));
    try {
      return await json(await request('GET', url, apiKey, { signal: controller.signal }));
    } catch (error) {
      if (fired && span < TIMEOUT_MS && error instanceof WireError) error.atDeadline = true;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }, deadline);
}

// One request line of the input file. The model and the token cap are per request, as the reference requires.
function lineOf(request) {
  const messages = [];
  if (request.system !== null) messages.push({ role: 'system', content: request.system });
  messages.push({ role: 'user', content: request.text });
  return JSON.stringify({
    custom_id: request.customId,
    method: 'POST',
    url: ENDPOINT,
    body: { model: request.model, max_tokens: request.maxTokens, messages },
  });
}

// OpenAI finish reasons in the stop reasons of the engine (see DELIVERABLE_STOPS and TRUNCATING_STOPS there).
const FINISH_TO_STOP = Object.freeze({ stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' });

// One output line normalized for the engine. A line with an error or a status other than 200 is errored, never delivered.
function normalize(line) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    throw new WireError('a results line is not JSON', false);
  }
  const customId = typeof row.custom_id === 'string' ? row.custom_id : null;
  const code = row.response?.status_code;
  if (row.error || code !== 200) {
    const error = row.error?.message ?? row.response?.body?.error?.message ?? row.error?.code ?? (code === undefined ? 'unknown outcome' : `HTTP ${code}`);
    return { customId, status: 'errored', text: '', stopReason: null, toolUse: false, error: mask(String(error)).slice(0, 200) };
  }
  const choice = row.response.body?.choices?.[0] ?? {};
  const message = choice.message ?? {};
  const finish = typeof choice.finish_reason === 'string' ? choice.finish_reason : null;
  return {
    customId,
    status: 'succeeded',
    text: typeof message.content === 'string' ? message.content : '',
    // The engine delivers on the Anthropic stop reasons, so the finish reason is named in those terms.
    stopReason: finish === null ? null : (Object.hasOwn(FINISH_TO_STOP, finish) ? FINISH_TO_STOP[finish] : finish),
    toolUse: Array.isArray(message.tool_calls) && message.tool_calls.length > 0,
    error: null,
  };
}

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

// Uploads the requests as one file, then creates the batch on it. A failure after the upload carries the file id.
// requests: [{ customId, model, maxTokens, system, text }]. Returns { remoteId, inputRef }.
async function submit({ baseUrl, apiKey, requests }) {
  const form = new FormData();
  form.append('purpose', 'batch');
  form.append('file', new Blob([`${requests.map(lineOf).join('\n')}\n`], { type: 'application/jsonl' }), 'requests.jsonl');
  let upload;
  try {
    upload = await json(await request('POST', `${baseUrl}/files`, apiKey, { multipart: form }));
  } catch (error) {
    // No batch exists before the upload is answered: nothing is billed and no batch can be matched, so the refusal is definite.
    // A lost answer or a 5xx may still have stored the file; a 4xx refusal did not.
    error.definite = true;
    error.uploadMayRemain = !(error.httpStatus >= 400 && error.httpStatus < 500);
    throw error;
  }
  if (typeof upload?.id !== 'string' || upload.id === '') throw new WireError('the upload answer names no file id', true);
  const inputRef = upload.id;
  let batch;
  try {
    batch = await json(await request('POST', `${baseUrl}/batches`, apiKey, {
      body: { input_file_id: inputRef, endpoint: ENDPOINT, completion_window: '24h' },
    }));
  } catch (error) {
    error.inputRef = inputRef;
    throw error;
  }
  if (typeof batch?.id !== 'string' || batch.id === '') throw new WireError('the create answer names no batch id', false, inputRef);
  return { remoteId: batch.id, inputRef };
}

// processingStatus is "ended" for a terminal batch. resultsUrl names its output file and errorUrl its error file (the requests that
// failed); a batch can carry both. A terminal batch with neither has no results at all: it is reported with endedWithoutResults,
// and the engine settles its items with batchStatus instead of waiting for a file that will not come.
async function status({ baseUrl, apiKey, remoteId, deadline = Infinity }) {
  const batch = await readJson(`${baseUrl}/batches/${encodeURIComponent(remoteId)}`, apiKey, deadline);
  const terminal = ENDED.includes(batch.status);
  const outputId = fileOf(batch.output_file_id);
  const errorId = fileOf(batch.error_file_id);
  return {
    processingStatus: terminal ? 'ended' : (batch.status ?? null),
    requestCounts: batch.request_counts ?? {},
    resultsUrl: outputId === null ? null : `${baseUrl}/files/${encodeURIComponent(outputId)}/content`,
    errorUrl: errorId === null ? null : `${baseUrl}/files/${encodeURIComponent(errorId)}/content`,
    endedWithoutResults: terminal && outputId === null && errorId === null,
    batchStatus: batch.status ?? null,
    createdAt: isoOf(batch.created_at),
  };
}

// Streams one results file line by line. The URL must be on the endpoint's origin, so the key never travels elsewhere.
// The start of the download is a read (retried); the body is bounded by the idle limit, re-armed on every chunk.
async function download(url, apiKey, idleMs, deadline = Infinity) {
  let controller = null;
  let idle = null;
  // The idle timer is capped by the deadline; a cut at the deadline is marked atDeadline.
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
  const response = await retrying(async () => {
    controller = new AbortController();
    arm();
    try {
      return await request('GET', url, apiKey, { signal: controller.signal });
    } catch (error) {
      clearTimeout(idle);
      if (cutAtDeadline && error instanceof WireError) error.atDeadline = true;
      throw error;
    }
  }, deadline);
  const out = [];
  const decoder = new TextDecoder();
  let pending = '';
  try {
    if (response.body) {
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

// The output file and the error file of a batch, read in that order: a batch can carry answers in one and failures in the other.
async function results({ baseUrl, apiKey, resultsUrl = null, errorUrl = null, deadline = Infinity, idleMs = RESULTS_IDLE_MS }) {
  let out = [];
  for (const url of [resultsUrl, errorUrl]) {
    if (url === null) continue;
    if (!sameOrigin(baseUrl, url)) throw new WireError('results_url is not on the endpoint origin', false);
    try {
      out = out.concat(await download(url, apiKey, idleMs, deadline));
    } catch (error) {
      // The paid answers of the output file are kept when the error file is missing (404): its items have no row, and the engine
      // fails them with 'no result line'. Any other failure of either file still fails the collect.
      if (url !== errorUrl || error.httpStatus !== 404) throw error;
    }
  }
  return out;
}

// Lists batches, newest first, one page of PAGE_LIMIT at a time. Paging stops at the first page that reaches a batch created
// before notBefore, since every later page is older. Throws when MAX_PAGES do not reach that point, or when a page is empty
// while more follow: a partial list cannot prove a match, and a complete list is the only proof that no batch exists.
async function list({ baseUrl, apiKey, notBefore, deadline = Infinity }) {
  const out = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (after !== null) query.set('after', after);
    const body = await readJson(`${baseUrl}/batches?${query}`, apiKey, deadline);
    if (!Array.isArray(body?.data)) throw new WireError('the list answer has no data array', false);
    for (const batch of body.data) {
      out.push({
        remoteId: batch.id,
        createdAt: isoOf(batch.created_at),
        inputRef: fileOf(batch.input_file_id),
        requestCounts: { total: batch.request_counts?.total ?? 0 },
      });
    }
    const oldest = body.data.at(-1);
    if (body.has_more !== true) return out;
    if (oldest === undefined) throw new WireError('the list says more batches follow on an empty page; the list is partial', false);
    if (Number(oldest.created_at) * 1000 < notBefore) return out;
    after = oldest.id;
  }
  throw new WireError(`the list has more than ${MAX_PAGES} pages inside the window; nothing can be matched`, false);
}

// One list call, no billing: verifies the key and the endpoint for `check`.
async function probe({ baseUrl, apiKey, deadline = Infinity }) {
  await readJson(`${baseUrl}/batches?limit=1`, apiKey, deadline);
}

async function cancel({ baseUrl, apiKey, remoteId }) {
  const batch = await json(await request('POST', `${baseUrl}/batches/${encodeURIComponent(remoteId)}/cancel`, apiKey));
  return { processingStatus: batch.status ?? null };
}

async function deleteFile(baseUrl, apiKey, id) {
  try {
    await request('DELETE', `${baseUrl}/files/${encodeURIComponent(id)}`, apiKey);
  } catch (error) {
    if (error.httpStatus !== 404) throw error; // already gone
  }
}

// Deletes the remote files of one attempt: its input file and, when the batch exists, its output and error files. A batch the
// provider no longer has (404) names no output or error file; its input file is still deleted.
async function removeFiles({ baseUrl, apiKey, remoteId, inputRef }) {
  const ids = inputRef ? [inputRef] : [];
  if (remoteId) {
    let batch = null;
    try {
      batch = await readJson(`${baseUrl}/batches/${encodeURIComponent(remoteId)}`, apiKey);
    } catch (error) {
      if (error.httpStatus !== 404) throw error;
    }
    // The batch's own input file too: a record that lost its input file id still reaches it through the batch.
    for (const id of [batch?.input_file_id, batch?.output_file_id, batch?.error_file_id]) {
      if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
    }
  }
  for (const id of ids) await deleteFile(baseUrl, apiKey, id);
}

module.exports = {
  name: NAME,
  defaultBaseUrl: DEFAULT_BASE_URL,
  defaultKeyEnv: DEFAULT_KEY_ENV,
  customIdMax: CUSTOM_ID_MAX,
  matchOnInput: true,
  customIdOf,
  WireError,
  submit,
  status,
  results,
  list,
  probe,
  cancel,
  removeFiles,
};
