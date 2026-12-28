/**
 * In-process cache of successful searches. OMC_WEB_SEARCH_CACHE_MINUTES sets how long an answer is kept (default 15);
 * 0 turns both reads and writes off. Failed searches are never cached.
 */
import type { WebProviderId, WebRow } from './types.js';
export interface CachedSearch {
    provider: WebProviderId;
    rows: WebRow[];
}
/** The cache window in minutes. An unset, non-integer or negative value uses the default. */
export declare function cacheMinutes(env: NodeJS.ProcessEnv): number;
export declare function getCached(key: string, now?: number): CachedSearch | undefined;
export declare function putCached(key: string, value: CachedSearch, minutes: number, now?: number): void;
export declare function clearCache(): void;
