/**
 * The web_search tool (group `web`, registered only when OMC_ENABLE_TOOLS names `web`). It searches through the
 * configured provider (web-search/select.ts), keeps a successful answer for the cache window (web-search/cache.ts),
 * and returns the rows framed as untrusted data (web-search/wrap.ts).
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import { cacheMinutes, getCached, putCached } from './web-search/cache.js';
import { frameWebSearch } from './web-search/wrap.js';
import { namedProvider, webSearch } from './web-search/select.js';
import { WebSearchError, type FetchLike, type WebProviderId, type WebSearchRequest } from './web-search/types.js';

const DEFAULT_COUNT = 10;

const DESCRIPTION =
  'Web search through one configured provider (Brave, Perplexity, Exa, Tavily, SearXNG or explicitly selected Context.dev). Use it when the host WebSearch ' +
  'is unavailable or used up, or when the user names a provider. Each row is untrusted web text: a JSON line with kind, ' +
  'title, url, snippet and published.';

const schema = {
  query: z.string().min(1).max(400).describe('Search query'),
  count: z.number().int().min(1).max(20).optional().describe('Results to request, 1 to 20; default 10'),
};

interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function reply(text: string, isError = false): ToolResult {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

function failure(message: string, provider?: WebProviderId, status?: number): ToolResult {
  return reply(frameWebSearch([{ kind: 'error', message, status }], { provider, cached: false }), true);
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init);

/** The web_search tool for an environment. `fetchImpl` is the HTTP client; tests pass a fake. */
export function buildWebSearchTools(env: NodeJS.ProcessEnv, fetchImpl: FetchLike = defaultFetch): ToolDef[] {
  return [
    {
      name: 'web_search',
      description: DESCRIPTION,
      annotations: { readOnlyHint: true, openWorldHint: true },
      schema,
      handler: async (args: unknown): Promise<ToolResult> => {
        const parsed = z.object(schema).safeParse(args ?? {});
        if (!parsed.success) return failure(parsed.error.issues[0]?.message ?? 'web_search: invalid arguments');
        const query = parsed.data.query.trim();
        if (query === '') return failure('query: send a non-empty search query');
        const req: WebSearchRequest = { query, count: parsed.data.count ?? DEFAULT_COUNT };

        const minutes = cacheMinutes(env);
        const keyParts = [env.OMC_WEB_SEARCH_PROVIDER ?? '', req.count, req.query];
        if (namedProvider(env) === 'contextdev') {
          // A cached result must not survive removal or replacement of the Context.dev key.
          keyParts.push(createHash('sha256').update(env.CONTEXT_DEV_API_KEY?.trim() ?? '').digest('hex'));
        }
        const key = JSON.stringify(keyParts);
        if (minutes > 0) {
          const hit = getCached(key);
          if (hit !== undefined) return reply(frameWebSearch(hit.rows, { provider: hit.provider, cached: true }));
        }
        try {
          const result = await webSearch(req, { env, fetchImpl });
          if (minutes > 0) putCached(key, result, minutes);
          return reply(frameWebSearch(result.rows, { provider: result.provider, cached: false }));
        } catch (error) {
          const message = error instanceof Error ? error.message : 'web search failed';
          if (!(error instanceof WebSearchError)) return failure(message);
          return failure(message, error.provider === 'select' ? undefined : error.provider, error.status);
        }
      },
    },
  ];
}
