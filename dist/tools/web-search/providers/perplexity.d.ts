/**
 * Perplexity, in two forms. With PERPLEXITY_API_KEY: the Search API, POST https://api.perplexity.ai/search, which returns
 * ranked results (title, url, snippet, date) and no generated answer. With only OPENROUTER_API_KEY: OpenRouter's chat
 * completions with the model perplexity/sonar, which returns an answer and url_citation annotations (the citations).
 */
import { type ProviderContext, type WebRow, type WebSearchRequest } from '../types.js';
export declare function searchPerplexity(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
