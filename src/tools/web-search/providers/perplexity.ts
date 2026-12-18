/**
 * Perplexity, in two forms. With PERPLEXITY_API_KEY: the Search API, POST https://api.perplexity.ai/search, which returns
 * ranked results (title, url, snippet, date) and no generated answer. With only OPENROUTER_API_KEY: OpenRouter's chat
 * completions with the model perplexity/sonar, which returns an answer and url_citation annotations (the citations).
 */

import { answerRow, resultRow } from '../row.js';
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

const SEARCH_ENDPOINT = 'https://api.perplexity.ai/search';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = 'perplexity/sonar';

export async function searchPerplexity(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const direct = ctx.env.PERPLEXITY_API_KEY?.trim();
  if (direct) return searchPerplexityApi(req, ctx, direct);
  return searchViaOpenRouter(req, ctx, ctx.env.OPENROUTER_API_KEY?.trim() ?? '');
}

async function searchPerplexityApi(req: WebSearchRequest, ctx: ProviderContext, key: string): Promise<WebRow[]> {
  const body = await requestJson('perplexity', ctx, SEARCH_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ query: req.query, max_results: req.count }),
  });
  return listAt(body, ['results']).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['snippet']),
      published: pathOf(item, ['date']),
    });
    return row ? [row] : [];
  });
}

// The answer comes first, then one hit per citation. The model decides the citations, so `count` caps them here.
async function searchViaOpenRouter(req: WebSearchRequest, ctx: ProviderContext, key: string): Promise<WebRow[]> {
  const body = await requestJson('perplexity', ctx, OPENROUTER_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: OPENROUTER_MODEL, messages: [{ role: 'user', content: req.query }] }),
  });
  const message = pathOf(body, ['choices', 0, 'message']);
  const rows: WebRow[] = [];
  const answer = answerRow(pathOf(message, ['content']));
  if (answer) rows.push(answer);
  for (const annotation of listAt(message, ['annotations']).slice(0, req.count)) {
    const citation = resultRow({
      title: pathOf(annotation, ['url_citation', 'title']),
      url: pathOf(annotation, ['url_citation', 'url']),
      snippet: pathOf(annotation, ['url_citation', 'content']),
    });
    if (citation) rows.push(citation);
  }
  return rows;
}
