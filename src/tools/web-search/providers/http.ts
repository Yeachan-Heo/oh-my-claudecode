/**
 * The HTTP step every provider shares, and the readers of the JSON a provider returns. The body is untrusted, so the
 * readers take `unknown` and return only what has the expected shape.
 */

import { cleanHostText } from '../../../../scripts/lib/context-text-sanitize.mjs';
import { maskSecrets } from '../secrets.js';
import { WebSearchError, type FetchInit, type FetchResponse, type ProviderContext, type WebProviderId } from '../types.js';

const REQUEST_TIMEOUT_MS = 15_000;
// The part of an error body that is shown: enough to tell a bad key from a bad request, and no more.
const DIAGNOSTIC_CHARACTERS = 200;

/**
 * Sends one request and returns the parsed JSON body. A network error, a timeout, a redirect, a status outside 2xx or a
 * body that is not JSON is a WebSearchError. A redirect is not followed, so the request never reaches another address
 * than the one that was checked. The text of an error is masked and bounded: a key value never appears in it.
 */
export async function requestJson(provider: WebProviderId, ctx: ProviderContext, url: string, init: FetchInit): Promise<unknown> {
  let response: FetchResponse;
  let text: string;
  try {
    response = await ctx.fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WebSearchError(provider, `request failed: ${maskSecrets(reason, ctx.env)}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new WebSearchError(provider, `HTTP ${response.status}: redirects are not followed`, response.status);
  }
  if (!response.ok) {
    const detail = cleanHostText(maskSecrets(text, ctx.env), DIAGNOSTIC_CHARACTERS);
    throw new WebSearchError(provider, detail === '' ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`, response.status);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new WebSearchError(provider, 'the response is not JSON');
  }
}

/** The value at a path of object keys and array indexes, or undefined when a step does not exist. */
export function pathOf(value: unknown, path: readonly (string | number)[]): unknown {
  let current = value;
  for (const step of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string | number, unknown>)[step];
  }
  return current;
}

/** The array at a path, or an empty list when the path does not hold an array. */
export function listAt(value: unknown, path: readonly (string | number)[]): unknown[] {
  const found = pathOf(value, path);
  return Array.isArray(found) ? found : [];
}
