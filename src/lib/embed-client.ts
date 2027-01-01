/**
 * Embedding client: one OpenAI-style request, POST {url}/embeddings, with the
 * model and the input texts, answered by one vector per text.
 *
 * Configuration comes from OMC_EMBED_URL, OMC_EMBED_MODEL and OMC_EMBED_KEY_ENV,
 * the last one naming the variable that holds the key. The endpoint must be
 * https, or http on the literal loopback addresses 127.0.0.1 and [::1]. The key
 * only goes into the Authorization header; it never appears in an error.
 */

import { MemoryEgressRefused, type MemoryEgress } from '../../scripts/lib/memory-egress.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);
const EMBED_TIMEOUT_MS = 30_000;
/** Characters sent per text; a longer text is cut, so one oversized page cannot fail a whole batch. */
const EMBED_INPUT_CHARS = 6000;
/** After a failed request the endpoint is not called again for this long; queries keep the keyword results meanwhile. */
const RETRY_AFTER_MS = 5 * 60_000;
/** Statuses that name the input as the problem, so the endpoint itself is still usable. */
const REJECTED_INPUT_STATUSES = new Set([400, 413, 422]);
/** Endpoint base URL to the epoch millisecond before which it is not called. */
const retryAfter = new Map<string, number>();

/** A non-2xx answer from the endpoint. */
export class EmbedHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`embedding endpoint answered HTTP ${status}`);
    this.name = 'EmbedHttpError';
    this.status = status;
  }
}

/** True when the endpoint refused the input itself (400, 413 or 422), not the endpoint or the key. */
export function isRejectedInput(error: unknown): boolean {
  return error instanceof EmbedHttpError && REJECTED_INPUT_STATUSES.has(error.status);
}

export interface EmbedConfig {
  /** Endpoint base URL, without the trailing /embeddings. */
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey: string | undefined;
  /** The egress of the memory the vectors belong to: every request goes through it. */
  readonly egress: MemoryEgress;
}

/**
 * The embedding configuration, or null when OMC_EMBED_URL is not set, or when the egress refuses the endpoint (a remote endpoint
 * under security.disableExternalLLM; a literal loopback address is still allowed), so memory searches by words. Throws when the
 * URL, the model or the key variable is unusable.
 */
export function readEmbedConfig(env: NodeJS.ProcessEnv, egress: MemoryEgress): EmbedConfig | null {
  const rawUrl = env.OMC_EMBED_URL?.trim();
  if (!rawUrl) return null;
  const url = parseEndpoint(rawUrl);
  // A remote endpoint is an external LLM provider, so it is not configured under disableExternalLLM.
  if (egress.refuses(url.href, 'allow')) return null;
  const model = env.OMC_EMBED_MODEL?.trim();
  if (!model) throw new Error('OMC_EMBED_MODEL is required when OMC_EMBED_URL is set');
  const keyVariable = env.OMC_EMBED_KEY_ENV?.trim();
  let apiKey: string | undefined;
  if (keyVariable) {
    apiKey = env[keyVariable]?.trim();
    if (!apiKey) throw new Error('the variable named by OMC_EMBED_KEY_ENV is empty');
    // The message names the variable but not the key: a key with a control or non-ASCII character cannot be sent in a header.
    if (/[^\x21-\x7e]/.test(apiKey)) throw new Error('the key in the variable named by OMC_EMBED_KEY_ENV has characters outside printable ASCII');
  }
  return { baseUrl: url.href.replace(/\/+$/, ''), model, apiKey, egress };
}

function parseEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('OMC_EMBED_URL is not a URL');
  }
  if (url.username || url.password) {
    throw new Error('OMC_EMBED_URL must not contain a username or password; put the key in the variable named by OMC_EMBED_KEY_ENV');
  }
  if (url.search || url.hash) throw new Error('OMC_EMBED_URL must not contain a query or fragment; the path /embeddings is added to it');
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) return url;
  throw new Error('OMC_EMBED_URL must use https, or http with 127.0.0.1 or [::1]');
}

/**
 * One vector per input text, in input order. Throws on a transport error, a non-2xx status or a malformed answer.
 * A failure pauses the endpoint for RETRY_AFTER_MS: calls in that window throw at once without a request.
 * A refused input (see isRejectedInput) does not pause it, so the other texts can still be sent.
 */
export async function embedTexts(config: EmbedConfig, inputs: string[], signal?: AbortSignal): Promise<number[][]> {
  if (inputs.length === 0) return [];
  if (Date.now() < (retryAfter.get(config.baseUrl) ?? 0)) {
    throw new Error('embedding endpoint is paused after a failed request');
  }
  try {
    return await requestEmbeddings(config, inputs.map(text => text.slice(0, EMBED_INPUT_CHARS)), signal);
  } catch (error) {
    // A refusal of the egress is a decision about this memory, not a failure of the endpoint, so it pauses nothing.
    if (!isRejectedInput(error) && !(error instanceof MemoryEgressRefused) && !signal?.aborted) pauseEmbedEndpoint(config);
    throw error;
  }
}

/** Stop calling the endpoint for RETRY_AFTER_MS, as after any failed request. */
export function pauseEmbedEndpoint(config: EmbedConfig): void {
  retryAfter.set(config.baseUrl, Date.now() + RETRY_AFTER_MS);
}

async function requestEmbeddings(config: EmbedConfig, inputs: string[], signal?: AbortSignal): Promise<number[][]> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
  const abort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  try {
    const response = await config.egress.fetch(`${config.baseUrl}/embeddings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: config.model, input: inputs }),
      redirect: 'error',
      signal: controller.signal,
    }, 'allow');
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // The body may already be closed or errored.
      }
      throw new EmbedHttpError(response.status);
    }
    return parseEmbeddings(await response.json(), inputs.length);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

function parseEmbeddings(body: unknown, expected: number): number[][] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new Error('embedding endpoint answered with the wrong number of vectors');
  }
  const rows = data.map((item, position) => {
    const row = item as { index?: unknown; embedding?: unknown };
    const embedding = row.embedding;
    if (!Array.isArray(embedding) || !embedding.every(value => typeof value === 'number' && Number.isFinite(value))) {
      throw new Error('embedding endpoint answered with a malformed vector');
    }
    return { index: typeof row.index === 'number' ? row.index : position, embedding: embedding as number[] };
  });
  rows.sort((a, b) => a.index - b.index);
  const dim = rows[0]?.embedding.length ?? 0;
  if (dim === 0 || rows.some(row => row.embedding.length !== dim)) {
    throw new Error('embedding endpoint answered with vectors of different sizes');
  }
  return rows.map(row => row.embedding);
}
