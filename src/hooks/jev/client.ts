/**
 * Zero-dependency Jev client (TypeSafe System One).
 *
 * POSTs {state, questions, model} - the model from options.model, else the
 * "jev-latest" alias - with bearer auth and an
 * AbortController timeout. No retry — the interactive path degrades instead.
 * Throws JevClientError on any failure; the resolver catches and degrades.
 */

import { isLoopbackJevEndpoint } from '../../../scripts/lib/jev-endpoint.mjs';
import type { JevAnswer, JevQuestionDef, JevQuestions, JevResponse } from './types.js';
import { NOUL_YES_THRESHOLD, noulIsYes } from '../../../scripts/lib/jev-answers.mjs';
import { LOOP_CONTINUATION_NOUL_YES_THRESHOLD } from '../../../scripts/lib/jev-points.mjs';

export { NOUL_YES_THRESHOLD, LOOP_CONTINUATION_NOUL_YES_THRESHOLD };

/** What a failed request tells about the endpoint (read by the opt-in shared breaker). */
export interface JevFailureDetails {
  /** HTTP status of a non-2xx response. */
  status?: number;
  /** Retry-After header of that response. */
  retryAfter?: string;
  /** Start of the body of a 429 response, read only when JevClientOptions.bodyForRetry asked for it. */
  body?: string;
  /** No HTTP response arrived at all: timeout or network error. */
  noResponse?: boolean;
}

export class JevClientError extends Error {
  readonly status?: number;
  readonly retryAfter?: string;
  readonly body?: string;
  readonly noResponse?: boolean;

  constructor(message: string, details: JevFailureDetails = {}) {
    super(message);
    this.name = 'JevClientError';
    this.status = details.status;
    this.retryAfter = details.retryAfter;
    this.body = details.body;
    this.noResponse = details.noResponse;
  }
}

export interface JevClientOptions {
  endpoint: string;
  /** Null only for a literal loopback endpoint, which takes no key; the key is never sent to one. */
  apiKey: string | null;
  timeoutMs: number;
  /**
   * Opt-in shared breaker: for a 429, called with the Retry-After header; when it
   * returns { maxChars }, that many characters of the response body are read
   * (the breaker takes a retry time from them). Without it no body is read.
   */
  bodyForRetry?: (retryAfter: string | undefined) => { maxChars: number } | undefined;
  /** Test hook: injected transport. Defaults to globalThis.fetch. */
  fetchFn?: typeof fetch;
  /**
   * Model named in the request body. Defaults to the JEV_MODEL alias; a
   * pinned version keeps thresholds tuned on it valid (OMC_JEV_MODEL).
   */
  model?: string;
}

export async function queryJev(
  state: unknown,
  questions: JevQuestions,
  options: JevClientOptions,
): Promise<JevResponse> {
  const fetchFn = options.fetchFn ?? fetch;
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let responded = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new JevClientError(`jev request timed out after ${options.timeoutMs}ms`, { noResponse: !responded }));
    }, options.timeoutMs);
  });
  try {
    const response = await Promise.race([fetchFn(options.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(options.apiKey !== null && !isLoopbackJevEndpoint(options.endpoint) ? { Authorization: `Bearer ${options.apiKey}` } : {}),
      },
      body: JSON.stringify({ state, questions: serializeQuestions(questions), model: options.model ?? JEV_MODEL }),
      // 'manual' hands back a 3xx reply, which is not ok: it fails the request (HTTP <status>) and is never followed to another address.
      redirect: 'manual',
      signal: controller.signal,
    }), timeoutPromise]);
    responded = true;
    if (!response.ok) {
      const retryAfter = response.headers?.get?.('retry-after') ?? undefined;
      const wanted = response.status === 429 ? options.bodyForRetry?.(retryAfter) : undefined;
      throw new JevClientError(`jev request failed: HTTP ${response.status}`, {
        status: response.status,
        retryAfter,
        ...(wanted ? { body: await readErrorBody(response, wanted.maxChars) } : {}),
      });
    }
    const body: unknown = await response.json();
    return validateJevResponse(body);
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof JevClientError)) {
      throw new JevClientError(`jev request timed out after ${options.timeoutMs}ms`, { noResponse: !responded });
    }
    throw error instanceof JevClientError
      ? error
      : new JevClientError(error instanceof Error ? error.message : String(error), { noResponse: !responded });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * The first `maxChars` characters of a failed response's body, or undefined when it cannot be read within a
 * second. The stream is read only as far as needed and then cancelled. Never throws.
 */
async function readErrorBody(response: Response, maxChars: number): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const read = async (): Promise<string> => {
      if (typeof response.body?.getReader !== 'function') return String(await response.text()).slice(0, maxChars);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = '';
      while (text.length < maxChars) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      return text.slice(0, maxChars);
    };
    return await Promise.race([
      read(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 1000);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
    try {
      await reader?.cancel();
    } catch {
      // The body is not needed any more.
    }
  }
}

export const JEV_MODEL = 'jev-latest';

/** A question as the API accepts it: `score` carries an ordered criteria list. */
type WireQuestion = Omit<JevQuestionDef, 'criteria'> & { criteria: Record<string, string> | string[] };

/**
 * Map authored questions onto the wire schema. Criteria are authored as a
 * named map for readability, but `score` questions are rejected with HTTP 422
 * (`Input should be a valid list`) unless the criteria are an ordered list of
 * descriptions from low to high; the answer legend then comes back keyed by
 * index. `choice` and `noul` take the map unchanged.
 */
export function serializeQuestions(questions: JevQuestions): Record<string, WireQuestion> {
  // Question names are keys from data: no prototype, so a name such as __proto__ is an entry of its own.
  const out: Record<string, WireQuestion> = Object.create(null);
  for (const [name, question] of Object.entries(questions)) {
    out[name] = question.type === 'score'
      ? { ...question, criteria: Object.values(question.criteria) }
      : question;
  }
  return out;
}

/**
 * Minimal response validation: object with a non-empty `answers` dict whose
 * entries are objects with a string `type`. Throws JevClientError otherwise.
 */
export function validateJevResponse(body: unknown): JevResponse {
  if (body === null || typeof body !== 'object') {
    throw new JevClientError('invalid response: expected object');
  }
  const { answers } = body as { answers?: unknown };
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    throw new JevClientError('invalid response: missing answers object');
  }
  const entries = Object.entries(answers as Record<string, unknown>);
  if (entries.length === 0) {
    throw new JevClientError('invalid response: answers is empty');
  }
  for (const [name, answer] of entries) {
    if (answer === null || typeof answer !== 'object' || typeof (answer as { type?: unknown }).type !== 'string') {
      throw new JevClientError(`invalid response: answer "${name}" has no string type`);
    }
  }
  return body as JevResponse;
}

/**
 * Read a Noul answer as yes/no. The API returns `noul` as the probability of
 * "yes" (0-1), not as a boolean, so `noul === true` never matches a real
 * answer. A boolean is still accepted; a missing, non-finite or out-of-range
 * (outside 0-1) value reads as "no". The rule lives in scripts/lib/jev-answers.mjs.
 * The threshold is the point's own: pass LOOP_CONTINUATION_NOUL_YES_THRESHOLD for loop-continuation,
 * the default NOUL_YES_THRESHOLD otherwise.
 */
export function noulAnswerIsYes(answer: JevAnswer | undefined, threshold: number = NOUL_YES_THRESHOLD): boolean {
  return noulIsYes(answer, threshold);
}
