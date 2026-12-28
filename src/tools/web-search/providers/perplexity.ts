/**
 * Perplexity, in two forms. With PERPLEXITY_API_KEY: the Search API, POST https://api.perplexity.ai/search, which returns
 * ranked results (title, url, snippet, date) and no generated answer. With only OPENROUTER_API_KEY: OpenRouter's chat
 * completions with the model perplexity/sonar, which returns an answer and url_citation annotations (the citations).
 */

import { isExternalLLMDisabled } from '../../../lib/security-config.js';
import { answerRow, resultRow } from '../row.js';
import { maskSecrets } from '../secrets.js';
import { WebSearchError, type ProviderContext, type WebRow, type WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

const SEARCH_ENDPOINT = 'https://api.perplexity.ai/search';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODEL = 'perplexity/sonar';

export async function searchPerplexity(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  // Both forms send the query to a remote service.
  if (isExternalLLMDisabled()) {
    throw new WebSearchError('perplexity', 'search is refused: disableExternalLLM is set in the security configuration');
  }
  const direct = ctx.env.PERPLEXITY_API_KEY?.trim();
  if (direct) return searchPerplexityApi(req, ctx, direct);
  return searchViaOpenRouter(req, ctx, ctx.env.OPENROUTER_API_KEY?.trim() ?? '');
}

// A 200 response that carries an `error` field is a failure of the provider. An empty list would be cached as a result.
function rejectErrorBody(body: unknown, env: NodeJS.ProcessEnv): void {
  const error = pathOf(body, ['error']);
  if (error === undefined || error === null) return;
  const detail = pathOf(body, ['error', 'message']);
  const text = typeof detail === 'string' && detail !== '' ? `: ${maskSecrets(detail, env)}` : '';
  throw new WebSearchError('perplexity', `the response reports an error${text}`);
}

async function searchPerplexityApi(req: WebSearchRequest, ctx: ProviderContext, key: string): Promise<WebRow[]> {
  const body = await requestJson('perplexity', ctx, SEARCH_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
      'X-Pplx-Integration': 'oh-my-claudecode',
    },
    body: JSON.stringify({ query: req.query, max_results: req.count }),
  });
  rejectErrorBody(body, ctx.env);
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
  rejectErrorBody(body, ctx.env);
  const message = pathOf(body, ['choices', 0, 'message']);
  // A response without an answer is a failure too. An empty list would be cached as a result.
  if (typeof message !== 'object' || message === null) {
    throw new WebSearchError('perplexity', 'the OpenRouter response has no answer');
  }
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
