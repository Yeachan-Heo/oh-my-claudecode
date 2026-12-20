/**
 * Tavily: POST https://api.tavily.com/search with the key as a Bearer token. Hits are in results (title, url, content,
 * published_date, which Tavily sets for news results only).
 */

import { resultRow } from '../row.js';
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

const ENDPOINT = 'https://api.tavily.com/search';

export async function searchTavily(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const body = await requestJson('tavily', ctx, ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.env.TAVILY_API_KEY?.trim() ?? ''}` },
    body: JSON.stringify({ query: req.query, max_results: req.count }),
  });
  return listAt(body, ['results']).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['content']),
      published: pathOf(item, ['published_date']),
    });
    return row ? [row] : [];
  });
}
