/**
 * The provider key variables, and the masking of their values in text that comes back from a provider. A provider may
 * echo a key in an error body; the key value is replaced before the text is shown or returned.
 */
export declare const KEY_VARS: readonly ["BRAVE_API_KEY", "PERPLEXITY_API_KEY", "OPENROUTER_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY"];
/** The text with every configured key value replaced by [redacted]. */
export declare function maskSecrets(text: string, env: NodeJS.ProcessEnv): string;
