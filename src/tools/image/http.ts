/**
 * Reads provider replies: the bounded body and the short, redacted message of an error reply.
 */

import { PROVIDER_BODY_MAX_BYTES, PROVIDER_OVERSIZED_MESSAGE, redactProviderText } from './guard.js';

const ERROR_EXCERPT_CHARS = 300;

/** The message of a provider error reply, redacted and cut to a short excerpt. */
export function providerErrorMessage(rawText: string, apiKey: string): string {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === 'string') message = parsed.error.message;
  } catch {
    message = undefined;
  }
  return redactProviderText(message ?? 'provider returned an error', apiKey).slice(0, ERROR_EXCERPT_CHARS);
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
