/**
 * Types of the web search tool: the rows a provider returns, the environment and HTTP client it reads, and the error
 * a failed search raises. The HTTP client is a parameter, so tests put a fake in place of fetch.
 */

/** A hit (results), a synthesized answer with its citations (answer), or a failure reported as a row (error). */
export type WebRowKind = 'results' | 'answer' | 'error';

/** One row of a search response. A field the provider does not give is absent. */
export interface WebRow {
  kind: WebRowKind;
  title?: string;
  url?: string;
  snippet?: string;
  published?: string;
  message?: string;
  status?: number;
}

export type WebProviderId = 'brave' | 'perplexity' | 'exa' | 'tavily' | 'searxng' | 'contextdev';

export type WebEnv = NodeJS.ProcessEnv;

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'manual' | 'follow' | 'error';
}

export interface FetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponse>;

export interface WebSearchRequest {
  query: string;
  count: number;
}

/** What a provider receives besides the request: the environment and the HTTP client. */
export interface ProviderContext {
  env: WebEnv;
  fetchImpl: FetchLike;
}

/**
 * A search failure. `provider` is the provider that failed, or `select` for a failure of the selection itself (no
 * provider configured, an unknown name). The message is safe to show: secret values are masked where it is made.
 */
export class WebSearchError extends Error {
  readonly provider: WebProviderId | 'select';
  readonly status?: number;

  constructor(provider: WebProviderId | 'select', message: string, status?: number) {
    super(message);
    this.name = 'WebSearchError';
    this.provider = provider;
    this.status = status;
  }
}
