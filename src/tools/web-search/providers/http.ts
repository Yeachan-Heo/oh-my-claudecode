/**
 * The HTTP step every provider shares, and the readers of the JSON a provider returns. The body is untrusted, so the
 * readers take `unknown` and return only what has the expected shape.
 */

import { WebSearchError, type FetchInit, type ProviderContext, type WebProviderId } from '../types.js';

/** Sends one request and returns the parsed JSON body. A status outside 2xx is a WebSearchError with that status. */
export async function requestJson(provider: WebProviderId, ctx: ProviderContext, url: string, init: FetchInit): Promise<unknown> {
  const response = await ctx.fetchImpl(url, init);
  const text = await response.text();
  if (!response.ok) throw new WebSearchError(provider, `HTTP ${response.status}`, response.status);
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
