/**
 * The client of the embedding providers: Ollama (POST /api/embed) and OpenAI-compatible (POST /v1/embeddings). It is the
 * only embedding client of OMC. Each input is masked with the provider redaction before it is sent. Inputs go in batches
 * of EMBED_BATCH_SIZE. A network error, a timeout, 429 and 5xx answers are retried up to three times with a growing wait.
 */

import type { SemanticConfig, SemanticProvider } from './config.js';
import { isOffRecordEgress } from '../../../scripts/lib/off-record-gate.mjs';
import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { getGitTopLevel } from '../../lib/worktree-paths.js';
// A static import, so the bundles of scripts/build-*.mjs carry the module. A path resolved at run time would point
// outside the package from bridge/.
import { mask } from '../../../scripts/provider/lib/redact.cjs';

export const EMBED_BATCH_SIZE = 32;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;
const REQUEST_TIMEOUT_MS = 60_000;
const ERROR_DETAIL_CHARS = 200;
// The most bytes of a failed answer's body that are read. A UTF-8 character has at most four bytes, so this reads far more
// than the characters that are kept, and the rest of the body is never buffered.
const ERROR_BODY_MAX_BYTES = 4096;
// The most bytes of a successful answer that are read per input. A vector of a few thousand values is far below this.
const ANSWER_BYTES_PER_INPUT = 256 * 1024;

export interface EmbedOptions {
  /** The first wait between retries; the next waits double. */
  retryBaseMs?: number;
  /** Retries after the first attempt. */
  retries?: number;
  /** The time limit of one request. */
  timeoutMs?: number;
}

const ROUTES: Record<SemanticProvider, string> = {
  ollama: '/api/embed',
  'openai-compatible': '/v1/embeddings',
};

function isVector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * The embeddings of an OpenAI-compatible answer in input order. Each row needs an integer index in 0..count-1, and no index
 * may repeat, so every input gets exactly one row.
 */
function inInputOrder(data: unknown[], count: number): unknown[] {
  const rows = new Array<unknown>(count);
  const seen = new Set<number>();
  for (const row of data) {
    const { index, embedding } = (typeof row === 'object' && row !== null ? row : {}) as {
      index?: unknown;
      embedding?: unknown;
    };
    if (typeof index !== 'number' || !Number.isInteger(index)) {
      throw new Error('embedding provider returned a malformed response: a row has no integer index');
    }
    if (index < 0 || index >= count) {
      throw new Error(`embedding provider returned a malformed response: index ${index} is outside 0..${count - 1}`);
    }
    if (seen.has(index)) {
      throw new Error(`embedding provider returned a malformed response: index ${index} appears more than once`);
    }
    seen.add(index);
    rows[index] = embedding;
  }
  return rows;
}

/** The vectors of one answer, in input order. Throws when the answer does not carry one vector of one size per input. */
function vectorsOf(provider: SemanticProvider, body: unknown, count: number): number[][] {
  const payload = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  let rows: unknown = null;
  if (provider === 'ollama') {
    rows = payload.embeddings;
  } else if (Array.isArray(payload.data) && payload.data.length === count) {
    rows = inInputOrder(payload.data, count);
  }
  if (!Array.isArray(rows) || rows.length !== count || !rows.every(isVector)) {
    throw new Error('embedding provider returned a malformed response');
  }
  if (new Set(rows.map((vector) => vector.length)).size !== 1) {
    throw new Error('embedding provider returned a malformed response: vectors differ in size');
  }
  return rows;
}

/**
 * The JSON of a successful answer. A body over `limit` bytes is refused and its stream is cancelled, so an endless answer
 * does not fill the memory. A body that cannot be read or parsed is null, which vectorsOf refuses.
 */
async function readAnswer(response: Response, limit: number): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return null;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let oversized = false;
  let broken = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) {
        oversized = true;
        break;
      }
      chunks.push(value);
    }
  } catch {
    broken = true;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  if (oversized) throw new Error(`embedding provider returned an answer over ${limit} bytes`);
  if (broken) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    return null;
  }
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function embedBatch(config: SemanticConfig, batch: string[], options: EmbedOptions): Promise<number[][]> {
  const url = `${config.baseUrl}${ROUTES[config.provider]}`;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const body = JSON.stringify({ model: config.model, input: batch });
  const retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS;
  const maxRetries = options.retries ?? MAX_RETRIES;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      // A redirect is not followed: the body would be sent again to the target, which may be another host.
      response = await fetch(url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      if (attempt >= maxRetries) throw new Error(`embedding provider unreachable: ${config.baseUrl}`);
      await wait(retryBaseMs * 2 ** attempt);
      continue;
    }
    if (response.ok) {
      const body = await readAnswer(response, batch.length * ANSWER_BYTES_PER_INPUT);
      return vectorsOf(config.provider, body, batch.length);
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt >= maxRetries) {
        throw new Error(`embedding provider returned HTTP ${response.status} after ${maxRetries} retries`);
      }
      await wait(retryBaseMs * 2 ** attempt);
      continue;
    }
    throw new Error(`embedding provider returned HTTP ${response.status}: ${await errorDetail(response, config.apiKey)}`);
  }
}

/**
 * The start of a failed answer's body, masked and cut to ERROR_DETAIL_CHARS. At most ERROR_BODY_MAX_BYTES are read and the
 * rest of the stream is cancelled, so an endless body holds neither the request nor the memory. The read part is masked as a
 * whole before it is cut, so a secret that crosses the cut is masked. A read that stops inside a token drops that partial
 * token first, so no fragment of a secret is kept.
 */
async function errorDetail(response: Response, apiKey: string | undefined): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  let finished = false;
  try {
    while (bytes < ERROR_BODY_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      const take = value.subarray(0, ERROR_BODY_MAX_BYTES - bytes);
      bytes += take.byteLength;
      text += decoder.decode(take, { stream: true });
    }
  } catch {
    // The body cannot be read to the end (the connection broke or the time limit passed): what was read is reported.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // The partial token is dropped before masking, so a masked secret earlier in the text cannot pull its fragment into the cut.
  // The class is the union of the token characters of the patterns in scripts/provider/lib/redact.cjs (Bearer has the widest set).
  if (!finished) text = text.replace(/[A-Za-z0-9._~+/=-]+$/, '');
  return displayText(text, apiKey).slice(0, ERROR_DETAIL_CHARS);
}

/**
 * The text as it is shown or stored: the API key and the secrets are masked, and control characters (ESC, NUL and the C1
 * range) become spaces, so provider text cannot move the cursor or set the title of a terminal.
 */
export function displayText(text: string, apiKey: string | undefined): string {
  const keyed = apiKey ? text.split(apiKey).join('[REDACTED]') : text;
  return mask(keyed).replace(/\p{Cc}/gu, ' ');
}

/** The text with secrets masked, as it is sent to a provider and as it is stored in the index. */
export function maskText(text: string): string {
  return mask(text);
}

/** One vector per input, in input order. Inputs are masked before they are sent. */
export async function embedTexts(config: SemanticConfig, inputs: string[], options: EmbedOptions = {}): Promise<number[][]> {
  if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
    throw new Error('this session is off-record: nothing is sent to the embedding provider');
  }
  // The project file that can set the switch is the one at the top of the git checkout, not only at the working directory.
  if (isExternalLLMDisabled(getGitTopLevel() ?? process.cwd()) && !isLoopbackJevEndpoint(config.baseUrl)) {
    throw new Error('the embedding endpoint is not a loopback address: blocked by security policy (disableExternalLLM)');
  }
  const vectors: number[][] = [];
  for (let start = 0; start < inputs.length; start += EMBED_BATCH_SIZE) {
    const batch = inputs.slice(start, start + EMBED_BATCH_SIZE).map((text) => mask(text));
    vectors.push(...(await embedBatch(config, batch, options)));
  }
  return vectors;
}
