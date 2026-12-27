/**
 * In-process cache of successful searches. OMC_WEB_SEARCH_CACHE_MINUTES sets how long an answer is kept (default 15);
 * 0 turns both reads and writes off. Failed searches are never cached.
 */

import type { WebProviderId, WebRow } from './types.js';

export interface CachedSearch {
  provider: WebProviderId;
  rows: WebRow[];
}

const DEFAULT_MINUTES = 15;
const MAX_ENTRIES = 50;

const entries = new Map<string, { expires: number; value: CachedSearch }>();

/** The cache window in minutes. An unset, non-integer or negative value uses the default. */
export function cacheMinutes(env: NodeJS.ProcessEnv): number {
  const raw = env.OMC_WEB_SEARCH_CACHE_MINUTES?.trim();
  if (!raw) return DEFAULT_MINUTES;
  const minutes = Number(raw);
  return Number.isInteger(minutes) && minutes >= 0 ? minutes : DEFAULT_MINUTES;
}

export function getCached(key: string, now: number = Date.now()): CachedSearch | undefined {
  const entry = entries.get(key);
  if (entry === undefined) return undefined;
  if (entry.expires <= now) {
    entries.delete(key);
    return undefined;
  }
  return entry.value;
}

export function putCached(key: string, value: CachedSearch, minutes: number, now: number = Date.now()): void {
  entries.delete(key);
  if (entries.size >= MAX_ENTRIES) {
    const oldest = entries.keys().next();
    if (!oldest.done) entries.delete(oldest.value);
  }
  entries.set(key, { expires: now + minutes * 60_000, value });
}

export function clearCache(): void {
  entries.clear();
}
