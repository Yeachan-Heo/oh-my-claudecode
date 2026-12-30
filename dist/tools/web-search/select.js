/**
 * Provider choice. OMC_WEB_SEARCH_PROVIDER names one provider and it is the only one tried. Without it, every provider
 * whose key is set is tried in priority order, and the first that answers wins. When all of them fail, the error of
 * the first one is raised.
 */
import { isExternalLLMDisabled } from '../../lib/security-config.js';
import { searchBrave } from './providers/brave.js';
import { searchExa } from './providers/exa.js';
import { searchPerplexity } from './providers/perplexity.js';
import { searchSearxng } from './providers/searxng.js';
import { searchTavily } from './providers/tavily.js';
import { WebSearchError } from './types.js';
const hasValue = (value) => (value ?? '').trim() !== '';
// In priority order: the lower the place, the earlier the provider is tried.
const PROVIDERS = [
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
function namedProvider(env) {
    return env.OMC_WEB_SEARCH_PROVIDER?.trim().toLowerCase() || undefined;
}
export async function webSearch(req, ctx) {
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
    let candidates = PROVIDERS.filter((provider) => provider.configured(ctx.env));
    // Perplexity sends the query to a remote service. With external models disabled it is tried only when it is the
    // sole configured provider, so the refusal does not hide the error of another provider.
    if (isExternalLLMDisabled() && candidates.length > 1) {
        candidates = candidates.filter((provider) => provider.id !== 'perplexity');
    }
    if (candidates.length === 0) {
        throw new WebSearchError('select', `No web search provider is configured. Set one of: ${PROVIDERS.map((p) => p.setup).join('; ')}.`);
    }
    let first;
    for (const provider of candidates) {
        try {
            return { provider: provider.id, rows: await provider.search(req, ctx) };
        }
        catch (error) {
            if (first === undefined)
                first = error;
        }
    }
    throw first;
}
