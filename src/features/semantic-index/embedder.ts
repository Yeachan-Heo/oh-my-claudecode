/**
 * The client of the embedding providers: Ollama (POST /api/embed) and OpenAI-compatible (POST /v1/embeddings). It is the
 * only embedding client of OMC. Each input is masked with the provider redaction before it is sent. Inputs go in batches
 * of EMBED_BATCH_SIZE. A network error, a timeout, 429 and 5xx answers are retried up to three times with a growing wait.
 */

import { createRequire } from 'module';
import type { SemanticConfig, SemanticProvider } from './config.js';

const { mask } = createRequire(import.meta.url)('../../../scripts/provider/lib/redact.cjs') as {
  mask: (text: string) => string;
};

export const EMBED_BATCH_SIZE = 32;
const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;
const REQUEST_TIMEOUT_MS = 60_000;
const ERROR_DETAIL_CHARS = 200;

export interface EmbedOptions {
  /** The first wait between retries; the next waits double. */
  retryBaseMs?: number;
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

/** The vectors of one answer, in input order. Throws when the answer does not carry one vector of one size per input. */
function vectorsOf(provider: SemanticProvider, body: unknown, count: number): number[][] {
  const payload = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  let rows: unknown = null;
  if (provider === 'ollama') {
    rows = payload.embeddings;
  } else if (Array.isArray(payload.data)) {
    rows = (payload.data as Array<{ index?: unknown; embedding?: unknown } | null>)
      .slice()
      .sort((a, b) => Number(a?.index) - Number(b?.index))
      .map((row) => row?.embedding);
  }
  if (!Array.isArray(rows) || rows.length !== count || !rows.every(isVector)) {
    throw new Error('embedding provider returned a malformed response');
  }
  if (new Set(rows.map((vector) => vector.length)).size !== 1) {
    throw new Error('embedding provider returned a malformed response: vectors differ in size');
  }
  return rows;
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
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      if (attempt >= MAX_RETRIES) throw new Error(`embedding provider unreachable: ${config.baseUrl}`);
      await wait(retryBaseMs * 2 ** attempt);
      continue;
    }
    if (response.ok) {
      const body: unknown = await response.json().catch(() => null);
      return vectorsOf(config.provider, body, batch.length);
    }
    if (response.status === 429 || response.status >= 500) {
      if (attempt >= MAX_RETRIES) {
        throw new Error(`embedding provider returned HTTP ${response.status} after ${MAX_RETRIES} retries`);
      }
      await wait(retryBaseMs * 2 ** attempt);
      continue;
    }
    const detail = mask((await response.text()).slice(0, ERROR_DETAIL_CHARS));
    throw new Error(`embedding provider returned HTTP ${response.status}: ${detail}`);
  }
}

/** The text with secrets masked, as it is sent to a provider and as it is stored in the index. */
export function maskText(text: string): string {
  return mask(text);
}

/** One vector per input, in input order. Inputs are masked before they are sent. */
export async function embedTexts(config: SemanticConfig, inputs: string[], options: EmbedOptions = {}): Promise<number[][]> {
  const vectors: number[][] = [];
  for (let start = 0; start < inputs.length; start += EMBED_BATCH_SIZE) {
    const batch = inputs.slice(start, start + EMBED_BATCH_SIZE).map((text) => mask(text));
    vectors.push(...(await embedBatch(config, batch, options)));
  }
  return vectors;
}
