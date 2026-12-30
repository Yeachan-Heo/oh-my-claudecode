/**
 * Requests to speech providers and the reading of their audio replies: one POST with the status check, the bounded
 * body and the short, redacted message of an error reply.
 */
/** One speech request ends after this long. */
export declare const TTS_TIMEOUT_MS: number;
/** A reply larger than this is refused (32 MiB). */
export declare const TTS_REPLY_MAX_BYTES: number;
/**
 * Masks the literal key first, then the key shapes, so a key the provider echoes back does not reach the model. The
 * order matters: the shape rule would rewrite the key before the literal match.
 */
export declare function maskSecrets(text: string, apiKey: string | undefined): string;
/** The body as bytes. Refused, and the stream cancelled, once it passes TTS_REPLY_MAX_BYTES. */
export declare function readReplyBytes(response: Response): Promise<Buffer>;
/**
 * One POST that returns audio, limited to TTS_TIMEOUT_MS from the start of the request. A non-2xx reply throws
 * `<label> failed (<status>): <excerpt>`, where the reply text is masked, cut to 300 characters and framed as an
 * untrusted CLI response. An empty audio reply is an error.
 */
export declare function postForAudio(url: string, headers: Record<string, string>, body: unknown, label: string, apiKey: string): Promise<Buffer>;
