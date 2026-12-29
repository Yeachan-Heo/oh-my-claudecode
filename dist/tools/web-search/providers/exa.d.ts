/**
 * Exa: POST https://api.exa.ai/search with the key in the x-api-key header and the page text requested as contents.
 * Hits are in results (title, url, text, publishedDate).
 */
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
export declare function searchExa(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
