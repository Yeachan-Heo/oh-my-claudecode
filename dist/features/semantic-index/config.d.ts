/**
 * Settings of the semantic index, read from the OMC_SEMANTIC_* environment. The index is off unless OMC_SEMANTIC_INDEX is
 * 1. A plain-http base URL is accepted only for the literal loopback addresses (the rule of the Jev endpoint), so code
 * never travels in clear text to a remote host. The API key comes from OMC_SEMANTIC_API_KEY only.
 */
export type SemanticProvider = 'ollama' | 'openai-compatible';
export interface SemanticConfig {
    provider: SemanticProvider;
    /** The server root, without a trailing slash. The embedding route is added by the embedder. */
    baseUrl: string;
    model: string;
    apiKey: string | undefined;
}
export declare function semanticIndexEnabled(env?: NodeJS.ProcessEnv): boolean;
export declare function readSemanticConfig(env?: NodeJS.ProcessEnv): SemanticConfig;
