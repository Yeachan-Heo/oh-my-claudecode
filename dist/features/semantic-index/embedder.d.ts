/**
 * The client of the embedding providers: Ollama (POST /api/embed) and OpenAI-compatible (POST /v1/embeddings). It is the
 * only embedding client of OMC. Each input is masked with the provider redaction before it is sent. Inputs go in batches
 * of EMBED_BATCH_SIZE. A network error, a timeout, 429 and 5xx answers are retried up to three times with a growing wait.
 */
import type { SemanticConfig } from './config.js';
export declare const EMBED_BATCH_SIZE = 32;
export interface EmbedOptions {
    /** The first wait between retries; the next waits double. */
    retryBaseMs?: number;
    /** Retries after the first attempt. */
    retries?: number;
    /** The time limit of one request. */
    timeoutMs?: number;
}
/**
 * The text as it is shown or stored: the API key and the secrets are masked, and control characters (ESC, NUL and the C1
 * range) become spaces, so provider text cannot move the cursor or set the title of a terminal.
 */
export declare function displayText(text: string, apiKey: string | undefined): string;
/** The text with secrets masked, as it is sent to a provider and as it is stored in the index. */
export declare function maskText(text: string): string;
/** One vector per input, in input order. Inputs are masked before they are sent. */
export declare function embedTexts(config: SemanticConfig, inputs: string[], options?: EmbedOptions): Promise<number[][]>;
