/**
 * Requests to image providers and the reading of their replies: one POST with the status check, the bounded body, the
 * JSON parse and the short, redacted message of an error reply.
 */

import { cutHead, PROVIDER_BODY_MAX_BYTES, PROVIDER_OVERSIZED_MESSAGE, redactProviderText } from './guard.js';

const ERROR_EXCERPT_CHARS = 300;

/** The message of a provider error reply, redacted and cut to a short excerpt. */
export function providerErrorMessage(rawText: string, apiKey: string): string {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: unknown }; message?: unknown };
    if (typeof parsed.error?.message === 'string') message = parsed.error.message;
    else if (typeof parsed.message === 'string') message = parsed.message;
  } catch {
    message = undefined;
  }
  return providerExcerpt(message ?? 'provider returned an error', apiKey);
}

/** One text of a provider reply, masked and cut to a short excerpt. Every error text of a reply goes through it. */
export function providerExcerpt(text: string, apiKey: string): string {
  return cutHead(redactProviderText(text, apiKey), ERROR_EXCERPT_CHARS);
}

/** The body as text. Refused, and the stream cancelled, once it passes PROVIDER_BODY_MAX_BYTES. */
export async function readProviderText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > PROVIDER_BODY_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(PROVIDER_OVERSIZED_MESSAGE);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > PROVIDER_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(PROVIDER_OVERSIZED_MESSAGE);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * One POST to a provider. A string body is sent as JSON; a FormData body keeps the content type that fetch gives it.
 * A non-2xx reply throws `<label> failed (<status>): <provider message>`. Returns the reply text.
 */
export async function postRequest(
  url: string,
  headers: Record<string, string>,
  body: string | FormData,
  signal: AbortSignal,
  label: string,
  apiKey: string,
): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    // A redirect is an error: the key, the prompt and the input images are not sent on to the host it names.
    redirect: 'error',
    headers: typeof body === 'string' ? { ...headers, 'content-type': 'application/json' } : headers,
    body,
    signal,
  });
  const rawText = await readProviderText(response);
  if (!response.ok) throw new Error(`${label} failed (${response.status}): ${providerErrorMessage(rawText, apiKey)}`);
  return rawText;
}

/** A JSON reply of a provider. A reply that is not JSON is an error that names the provider. */
export function parseJsonReply<T>(rawText: string, provider: string): T {
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error(`${provider} returned a reply that is not JSON.`);
  }
}
