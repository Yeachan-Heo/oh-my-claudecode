/**
 * Provider choice. OMC_WEB_SEARCH_PROVIDER names one provider and it is the only one tried. Without it, every provider
 * whose key is set is tried in priority order, and the first that answers wins. When all of them fail, the error of
 * the first one is raised.
 */
import { type ProviderContext, type WebEnv, type WebProviderId, type WebRow, type WebSearchRequest } from './types.js';
export interface WebProvider {
    id: WebProviderId;
    /** The environment names that configure the provider, as shown in the error that lists them. */
    setup: string;
    configured(env: WebEnv): boolean;
    search(req: WebSearchRequest, ctx: ProviderContext): Promise<WebRow[]>;
}
export interface WebSearchResult {
    provider: WebProviderId;
    rows: WebRow[];
}
export declare function webSearch(req: WebSearchRequest, ctx: ProviderContext): Promise<WebSearchResult>;
