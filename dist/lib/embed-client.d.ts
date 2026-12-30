/**
 * Embedding client: one OpenAI-style request, POST {url}/embeddings, with the
 * model and the input texts, answered by one vector per text.
 *
 * Configuration comes from OMC_EMBED_URL, OMC_EMBED_MODEL and OMC_EMBED_KEY_ENV,
 * the last one naming the variable that holds the key. The endpoint must be
 * https, or http on the literal loopback addresses 127.0.0.1 and [::1]. The key
 * only goes into the Authorization header; it never appears in an error.
 */
/** A non-2xx answer from the endpoint. */
export declare class EmbedHttpError extends Error {
    readonly status: number;
    constructor(status: number);
}
/** True when the endpoint refused the input itself (400, 413 or 422), not the endpoint or the key. */
export declare function isRejectedInput(error: unknown): boolean;
export interface EmbedConfig {
    /** Endpoint base URL, without the trailing /embeddings. */
    readonly baseUrl: string;
    readonly model: string;
    readonly apiKey: string | undefined;
}
/**
 * The embedding configuration, or null when OMC_EMBED_URL is not set, or when security.disableExternalLLM is set (by the
 * process or by the project file of projectDir) and the endpoint is not a loopback address (memory then searches by words).
 * Throws when the URL, the model or the key variable is unusable.
 */
export declare function readEmbedConfig(env?: NodeJS.ProcessEnv, projectDir?: string): EmbedConfig | null;
/**
 * One vector per input text, in input order. Throws on a transport error, a non-2xx status or a malformed answer.
 * A failure pauses the endpoint for RETRY_AFTER_MS: calls in that window throw at once without a request.
 * A refused input (see isRejectedInput) does not pause it, so the other texts can still be sent.
 */
export declare function embedTexts(config: EmbedConfig, inputs: string[], signal?: AbortSignal): Promise<number[][]>;
/** Stop calling the endpoint for RETRY_AFTER_MS, as after any failed request. */
export declare function pauseEmbedEndpoint(config: EmbedConfig): void;
