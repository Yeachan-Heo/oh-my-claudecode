/**
 * Brave Search, web search endpoint: GET https://api.search.brave.com/res/v1/web/search with the key in the
 * X-Subscription-Token header. Hits are in web.results (title, url, description, page_age).
 */
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
export declare function searchBrave(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
