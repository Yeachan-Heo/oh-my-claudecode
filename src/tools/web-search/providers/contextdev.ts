import { resultRow } from '../row.js';
import { CONTEXT_DEV_KEY_PATTERN, maskSecrets } from '../secrets.js';
import { WebSearchError, type ProviderContext, type WebRow, type WebSearchRequest } from '../types.js';
import { pathOf, requestJson } from './http.js';

const ENDPOINT = 'https://api.context.dev/v1/search';

export async function searchContextDev(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const key = ctx.env.CONTEXT_DEV_API_KEY?.trim() ?? '';
  if (!CONTEXT_DEV_KEY_PATTERN.test(key)) throw new WebSearchError('contextdev', 'CONTEXT_DEV_API_KEY is missing or invalid');
  const body = await requestJson('contextdev', ctx, ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: req.query, limit: req.count }),
  });
  const results = pathOf(body, ['results']);
  if (!Array.isArray(results)) throw new WebSearchError('contextdev', 'response is missing results');
  return results.slice(0, req.count).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['description']),
      published: pathOf(item, ['published_at']),
    });
    if (!row?.url) return [];
    const url = new URL(row.url);
    try {
      if (url.username || url.password || url.href.includes(key) || decodeURIComponent(url.href).includes(key)) return [];
    } catch {
      return [];
    }
    if (row.title) row.title = maskSecrets(row.title, ctx.env);
    if (row.snippet) row.snippet = maskSecrets(row.snippet, ctx.env);
    return [row];
  });
}
