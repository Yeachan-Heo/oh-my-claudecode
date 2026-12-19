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
// that a batch is matched only by that file id.

const { mask } = require('./redact.cjs');

const NAME = 'openai-compatible';
// No default endpoint or key variable: every provider that speaks this protocol has its own, set in the profile.
const DEFAULT_BASE_URL = null;
const DEFAULT_KEY_ENV = null;
// A conservative bound: the reference gives custom_id no length limit, and the engine's ids are short.
const CUSTOM_ID_MAX = 64;
const ENDPOINT = '/v1/chat/completions';
const TIMEOUT_MS = 60000;
const PAGE_LIMIT = 100;
const MAX_PAGES = 20;
const ENDED = Object.freeze(['completed', 'failed', 'expired', 'cancelled']);

class WireError extends Error {
  constructor(message, definite, inputRef = null) {
    super(message);
    this.name = 'WireError';
    this.definite = definite;
    this.inputRef = inputRef;
  }
}

// The engine id <item>#<attempt> is the custom_id unchanged.
const customIdOf = (engineId) => engineId;

async function request(method, url, apiKey, { body, multipart } = {}) {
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
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new WireError(`network error (${error.cause?.code ?? error.name}); the request may or may not have been accepted`, false);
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
    // A 4xx answer is a refusal; a 5xx answer or a dropped connection leaves the outcome unknown.
    const refused = response.status >= 400 && response.status < 500;
    throw Object.assign(new WireError(mask(text), refused), { httpStatus: response.status });
  }
  return response;
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    throw new WireError('the answer is not JSON', false);
  }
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

// One output line normalized for the engine. A line with an error or a status other than 200 is errored, never delivered.
// OpenAI finish reasons in the stop reasons of the engine (see DELIVERABLE_STOPS and TRUNCATING_STOPS there).
const FINISH_TO_STOP = Object.freeze({ stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' });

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
    const error = row.error?.message ?? row.error?.code ?? (code === undefined ? 'unknown outcome' : `HTTP ${code}`);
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
  const upload = await json(await request('POST', `${baseUrl}/files`, apiKey, { multipart: form }));
  if (typeof upload?.id !== 'string' || upload.id === '') throw new WireError('the upload answer names no file id', false);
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

// processingStatus is "ended" only for a batch that finished with its output file. A batch that ended without one stays
// visible with its own status, so the engine never waits for a results file that will not come.
async function status({ baseUrl, apiKey, remoteId }) {
  const batch = await json(await request('GET', `${baseUrl}/batches/${encodeURIComponent(remoteId)}`, apiKey));
  const hasOutput = typeof batch.output_file_id === 'string' && batch.output_file_id !== '';
  const ended = ENDED.includes(batch.status) && hasOutput;
  return {
    processingStatus: ended ? 'ended' : (batch.status ?? null),
    requestCounts: batch.request_counts ?? {},
    resultsUrl: hasOutput ? `${baseUrl}/files/${encodeURIComponent(batch.output_file_id)}/content` : null,
  };
}

// Streams the output file line by line. The results URL must be on the endpoint's origin, so the key never travels elsewhere.
async function results({ baseUrl, apiKey, resultsUrl }) {
  if (!sameOrigin(baseUrl, resultsUrl)) throw new WireError('results_url is not on the endpoint origin', false);
  const response = await request('GET', resultsUrl, apiKey);
  const out = [];
  const decoder = new TextDecoder();
  let pending = '';
  if (response.body) {
    for await (const chunk of response.body) {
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
  return out;
}

// Lists batches, newest first, up to MAX_PAGES pages. Throws when the list is incomplete: a partial list cannot prove a match.
async function list({ baseUrl, apiKey }) {
  const out = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT) });
    if (after !== null) query.set('after', after);
    const body = await json(await request('GET', `${baseUrl}/batches?${query}`, apiKey));
    if (!Array.isArray(body?.data)) throw new WireError('the list answer has no data array', false);
    for (const batch of body.data) {
      const created = Number(batch.created_at);
      out.push({
        remoteId: batch.id,
        createdAt: Number.isFinite(created) ? new Date(created * 1000).toISOString() : null,
        inputRef: typeof batch.input_file_id === 'string' ? batch.input_file_id : null,
        requestCounts: { total: batch.request_counts?.total ?? 0 },
      });
    }
    if (body.has_more !== true || body.data.length === 0) return out;
    after = body.data[body.data.length - 1].id;
  }
  throw new WireError(`the list has more than ${MAX_PAGES} pages; nothing can be matched`, false);
}

// One list call, no billing: verifies the key and the endpoint for `check`.
async function probe({ baseUrl, apiKey }) {
  await json(await request('GET', `${baseUrl}/batches?limit=1`, apiKey));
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

// Deletes the remote files of one attempt: its input file and, when the batch exists, its output and error files.
async function removeFiles({ baseUrl, apiKey, remoteId, inputRef }) {
  const ids = inputRef ? [inputRef] : [];
  if (remoteId) {
    const batch = await json(await request('GET', `${baseUrl}/batches/${encodeURIComponent(remoteId)}`, apiKey));
    for (const id of [batch.output_file_id, batch.error_file_id]) {
      if (typeof id === 'string' && id !== '') ids.push(id);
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
