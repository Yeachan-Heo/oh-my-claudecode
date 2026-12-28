/**
 * Types of the web search tool: the rows a provider returns, the environment and HTTP client it reads, and the error
 * a failed search raises. The HTTP client is a parameter, so tests put a fake in place of fetch.
 */
/**
 * A search failure. `provider` is the provider that failed, or `select` for a failure of the selection itself (no
 * provider configured, an unknown name). The message is safe to show: secret values are masked where it is made.
 */
export class WebSearchError extends Error {
    provider;
    status;
    constructor(provider, message, status) {
        super(message);
        this.name = 'WebSearchError';
        this.provider = provider;
        this.status = status;
    }
}
