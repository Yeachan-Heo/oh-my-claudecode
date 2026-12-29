/**
 * Tavily: POST https://api.tavily.com/search with the key as a Bearer token. Hits are in results (title, url, content,
 * published_date, which Tavily sets for news results only).
 */
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
export declare function searchTavily(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
