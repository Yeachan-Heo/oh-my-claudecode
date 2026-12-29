/**
 * SearXNG, a self-hosted metasearch instance: GET {SEARXNG_BASE_URL}/search?q=...&format=json (the instance must allow the
 * json format). Hits are in results (title, url, content, publishedDate).
 *
 * The base URL goes through the SSRF guard, so a loopback or private host is refused. OMC_WEB_SEARCH_ALLOW_PRIVATE=1 lets
 * it through, for an instance that runs on the same machine or the same network.
 */
import { type ProviderContext, type WebRow, type WebSearchRequest } from '../types.js';
export declare function searchSearxng(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
