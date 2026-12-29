/**
 * Requests to image providers and the reading of their replies: one POST with the status check, the bounded body, the
 * JSON parse and the short, redacted message of an error reply.
 */
/** The message of a provider error reply, redacted and cut to a short excerpt. */
export declare function providerErrorMessage(rawText: string, apiKey: string): string;
/** One text of a provider reply, masked and cut to a short excerpt. Every error text of a reply goes through it. */
export declare function providerExcerpt(text: string, apiKey: string): string;
/** The body as text. Refused, and the stream cancelled, once it passes PROVIDER_BODY_MAX_BYTES. */
export declare function readProviderText(response: Response): Promise<string>;
/**
 * One POST to a provider. A string body is sent as JSON; a FormData body keeps the content type that fetch gives it.
 * A non-2xx reply throws `<label> failed (<status>): <provider message>`. Returns the reply text.
 */
export declare function postRequest(url: string, headers: Record<string, string>, body: string | FormData, signal: AbortSignal, label: string, apiKey: string): Promise<string>;
/** A JSON reply of a provider. A reply that is not JSON is an error that names the provider. */
export declare function parseJsonReply<T>(rawText: string, provider: string): T;
