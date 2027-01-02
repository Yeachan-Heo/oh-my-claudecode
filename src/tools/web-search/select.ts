/**
 * Provider choice. OMC_WEB_SEARCH_PROVIDER names one provider and it is the only one tried. Without it, configured
 * automatic providers are tried in priority order, and the first that answers wins. When all of them fail, the error
 * of the first one is raised.
 */

import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { searchBrave } from './providers/brave.js';
import { searchContextDev } from './providers/contextdev.js';
import { searchExa } from './providers/exa.js';
import { searchPerplexity } from './providers/perplexity.js';
import { searchSearxng } from './providers/searxng.js';
import { searchTavily } from './providers/tavily.js';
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
  {
    id: 'perplexity',
    setup: 'PERPLEXITY_API_KEY or OPENROUTER_API_KEY',
    configured: (env) => hasValue(env.PERPLEXITY_API_KEY) || hasValue(env.OPENROUTER_API_KEY),
    search: searchPerplexity,
  },
  { id: 'exa', setup: 'EXA_API_KEY', configured: (env) => hasValue(env.EXA_API_KEY), search: searchExa },
  { id: 'tavily', setup: 'TAVILY_API_KEY', configured: (env) => hasValue(env.TAVILY_API_KEY), search: searchTavily },
  { id: 'searxng', setup: 'SEARXNG_BASE_URL', configured: (env) => hasValue(env.SEARXNG_BASE_URL), search: searchSearxng },
];

const CONTEXT_DEV: WebProvider = {
  id: 'contextdev',
  setup: 'CONTEXT_DEV_API_KEY',
  configured: (env) => hasValue(env.CONTEXT_DEV_API_KEY),
  search: searchContextDev,
};

export interface WebSearchResult {
  provider: WebProviderId;
  rows: WebRow[];
}

export function namedProvider(env: NodeJS.ProcessEnv): string | undefined {
  return env.OMC_WEB_SEARCH_PROVIDER?.trim().toLowerCase() || undefined;
}

export async function webSearch(req: WebSearchRequest, ctx: ProviderContext): Promise<WebSearchResult> {
  const named = namedProvider(ctx.env);
  if (named) {
    const provider = named === CONTEXT_DEV.id ? CONTEXT_DEV : PROVIDERS.find((candidate) => candidate.id === named);
    if (provider === undefined) {
      throw new WebSearchError('select', `OMC_WEB_SEARCH_PROVIDER: unknown provider "${named}"; use one of ${PROVIDERS.map((p) => p.id).join(', ')}, ${CONTEXT_DEV.id}`);
    }
    if (!provider.configured(ctx.env)) {
      throw new WebSearchError('select', `${provider.id} is selected but ${provider.setup} is not set`);
    }
    return { provider: provider.id, rows: await provider.search(req, ctx) };
  }

  let candidates = PROVIDERS.filter((provider) => provider.configured(ctx.env));
  // Perplexity sends the query to a remote service. With external models disabled it is tried only when it is the
  // sole configured provider, so the refusal does not hide the error of another provider.
  if (isExternalLLMDisabled() && candidates.length > 1) {
    candidates = candidates.filter((provider) => provider.id !== 'perplexity');
  }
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
