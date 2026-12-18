/**
 * Provider choice. OMC_WEB_SEARCH_PROVIDER names one provider and it is the only one tried. Without it, every provider
 * whose key is set is tried in priority order, and the first that answers wins. When all of them fail, the error of
 * the first one is raised.
 */

import { searchBrave } from './providers/brave.js';
import { WebSearchError, type ProviderContext, type WebEnv, type WebProviderId, type WebRow, type WebSearchRequest } from './types.js';

export interface WebProvider {
  id: WebProviderId;
  /** The environment names that configure the provider, as shown in the error that lists them. */
  setup: string;
  configured(env: WebEnv): boolean;
  search(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
}

const hasValue = (value: string | undefined): boolean => (value ?? '').trim() !== '';

// In priority order: the lower the place, the earlier the provider is tried.
const PROVIDERS: readonly WebProvider[] = [
  { id: 'brave', setup: 'BRAVE_API_KEY', configured: (env) => hasValue(env.BRAVE_API_KEY), search: searchBrave },
];

export interface WebSearchResult {
  provider: WebProviderId;
  rows: WebRow[];
}

function namedProvider(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_WEB_SEARCH_PROVIDER?.trim().toLowerCase() || undefined;
}

export async function webSearch(req: WebSearchRequest, ctx: ProviderContext): Promise<WebSearchResult> {
  const named = namedProvider(ctx.env);
  if (named) {
    const provider = PROVIDERS.find((candidate) => candidate.id === named);
    if (provider === undefined) {
      throw new WebSearchError('select', `OMC_WEB_SEARCH_PROVIDER: unknown provider "${named}"; use one of ${PROVIDERS.map((p) => p.id).join(', ')}`);
    }
    if (!provider.configured(ctx.env)) {
      throw new WebSearchError('select', `${provider.id} is selected but ${provider.setup} is not set`);
    }
    return { provider: provider.id, rows: await provider.search(req, ctx) };
  }

  const candidates = PROVIDERS.filter((provider) => provider.configured(ctx.env));
  if (candidates.length === 0) {
    throw new WebSearchError('select', `No web search provider is configured. Set one of: ${PROVIDERS.map((p) => p.setup).join('; ')}.`);
  }
  let first: unknown;
  for (const provider of candidates) {
    try {
      return { provider: provider.id, rows: await provider.search(req, ctx) };
    } catch (error) {
      if (first === undefined) first = error;
    }
  }
  throw first;
}
