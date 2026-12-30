/**
 * The reply of web_search: a meta line, then the rows inside one untrusted-data envelope. The envelope is the frame the
 * hooks use (untrustedEnvelopeAround in scripts/lib/context-text-sanitize.mjs). The whole reply stays within
 * WEB_SEARCH_BUDGET_BYTES: the longest texts are cut first, so the shorter texts stay whole. The last rows go only when
 * the URLs alone do not fit.
 */
import type { WebRow } from './types.js';
export declare const WEB_SEARCH_BUDGET_BYTES = 12000;
export interface WebSearchMeta {
    provider?: string;
    cached: boolean;
}
/** The reply for a list of rows. A row past the room is dropped, and the flag `truncated` says so. */
export declare function frameWebSearch(rows: WebRow[], meta: WebSearchMeta, budget?: number): string;
