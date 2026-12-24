/**
 * SearXNG, a self-hosted metasearch instance: GET {SEARXNG_BASE_URL}/search?q=...&format=json (the instance must allow the
 * json format). Hits are in results (title, url, content, publishedDate).
 *
 * The base URL goes through the SSRF guard, so a loopback or private host is refused. OMC_WEB_SEARCH_ALLOW_PRIVATE=1 lets
 * it through, for an instance that runs on the same machine or the same network.
 */

import { validateUrlForSSRF } from '../../../utils/ssrf-guard.js';
import { resultRow } from '../row.js';
import { WebSearchError, type ProviderContext, type WebRow, type WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

function searxngBase(env: NodeJS.ProcessEnv): URL {
  const raw = env.SEARXNG_BASE_URL?.trim() ?? '';
  if (env.OMC_WEB_SEARCH_ALLOW_PRIVATE === '1') {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WebSearchError('searxng', 'SEARXNG_BASE_URL is not a valid URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new WebSearchError('searxng', 'SEARXNG_BASE_URL must be an http or https URL');
    }
    if (url.username || url.password) throw new WebSearchError('searxng', 'SEARXNG_BASE_URL must not contain credentials');
    return url;
  }
  const check = validateUrlForSSRF(raw);
  if (!check.allowed) {
    throw new WebSearchError(
      'searxng',
      `SEARXNG_BASE_URL refused: ${check.reason}. A loopback or private SearXNG needs OMC_WEB_SEARCH_ALLOW_PRIVATE=1.`,
    );
  }
  return new URL(raw);
}

export async function searchSearxng(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const base = searxngBase(ctx.env);
  const endpoint = new URL('search', base.pathname.endsWith('/') ? base : `${base.href}/`);
  endpoint.searchParams.set('q', req.query);
  endpoint.searchParams.set('format', 'json');
  const body = await requestJson('searxng', ctx, endpoint.href, { method: 'GET', headers: { Accept: 'application/json' } });
  const rows = listAt(body, ['results']).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['content']),
      published: pathOf(item, ['publishedDate']),
    });
    return row ? [row] : [];
  });
  // An instance may return more hits than asked for. The count is the limit of the reply.
  return rows.slice(0, req.count);
}
