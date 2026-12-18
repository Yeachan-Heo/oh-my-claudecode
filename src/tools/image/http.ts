/**
 * Shared guards for the provider replies: a size cap on the body and the redaction of text that comes from a provider.
 */

import { redactTokens } from '../../notifications/redact.js';

/** A provider reply larger than this is refused (64 MiB). */
export const PROVIDER_BODY_MAX_BYTES = 64 * 1024 * 1024;

const ERROR_EXCERPT_CHARS = 300;

export const PROVIDER_OVERSIZED_MESSAGE = 'Provider image response exceeded the supported size.';

/**
 * Masks the key shapes in `text` and the literal key. Every error text from a provider goes through this, so a key the
 * provider echoes back does not reach the model.
 */
export function redactProviderText(text: string, apiKey: string | undefined): string {
  const masked = redactTokens(text, { keyShapes: true });
  return apiKey ? masked.split(apiKey).join('[redacted]') : masked;
}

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
