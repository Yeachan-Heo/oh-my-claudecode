/**
 * Brave Search, web search endpoint: GET https://api.search.brave.com/res/v1/web/search with the key in the
 * X-Subscription-Token header. Hits are in web.results (title, url, description, page_age).
 */

import { resultRow } from '../row.js';
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

const ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

export async function searchBrave(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const url = new URL(ENDPOINT);
  url.searchParams.set('q', req.query);
  url.searchParams.set('count', String(req.count));
  const body = await requestJson('brave', ctx, url.href, {
    method: 'GET',
    headers: { Accept: 'application/json', 'X-Subscription-Token': ctx.env.BRAVE_API_KEY?.trim() ?? '' },
  });
  return listAt(body, ['web', 'results']).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['description']),
      published: pathOf(item, ['page_age']),
    });
    return row ? [row] : [];
  });
}
