/**
 * Exa: POST https://api.exa.ai/search with the key in the x-api-key header and the page text requested as contents.
 * Hits are in results (title, url, text, publishedDate).
 */

import { resultRow } from '../row.js';
import type { ProviderContext, WebRow, WebSearchRequest } from '../types.js';
import { listAt, pathOf, requestJson } from './http.js';

const ENDPOINT = 'https://api.exa.ai/search';
const SNIPPET_CHARACTERS = 1000;

export async function searchExa(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]> {
  const body = await requestJson('exa', ctx, ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': ctx.env.EXA_API_KEY?.trim() ?? '' },
    body: JSON.stringify({
      query: req.query,
      numResults: req.count,
      contents: { text: { maxCharacters: SNIPPET_CHARACTERS } },
    }),
  });
  return listAt(body, ['results']).flatMap((item) => {
    const row = resultRow({
      title: pathOf(item, ['title']),
      url: pathOf(item, ['url']),
      snippet: pathOf(item, ['text']),
      published: pathOf(item, ['publishedDate']),
    });
    return row ? [row] : [];
  });
}
