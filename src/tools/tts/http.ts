/**
 * Requests to speech providers and the reading of their audio replies: one POST with the status check, the bounded
 * body and the short, redacted message of an error reply.
 */

import { redactTokens } from '../../notifications/redact.js';

/** One speech request ends after this long. */
export const TTS_TIMEOUT_MS = 60 * 1000;

/** A reply larger than this is refused (32 MiB). */
export const TTS_REPLY_MAX_BYTES = 32 * 1024 * 1024;

const ERROR_EXCERPT_CHARS = 300;

/** Masks the key shapes in `text` and the literal key, so a key the provider echoes back does not reach the model. */
export function maskSecrets(text: string, apiKey: string | undefined): string {
  const masked = redactTokens(text, { keyShapes: true });
  return apiKey ? masked.split(apiKey).join('[redacted]') : masked;
}

/** The body as bytes. Refused, and the stream cancelled, once it passes TTS_REPLY_MAX_BYTES. */
export async function readReplyBytes(response: Response): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > TTS_REPLY_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('The speech reply is larger than 32 MB.');
  }
  if (!response.body) return Buffer.alloc(0);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > TTS_REPLY_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error('The speech reply is larger than 32 MB.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/**
 * One POST that returns audio. A non-2xx reply throws `<label> failed (<status>): <excerpt>`, with the reply text
 * masked and cut to 300 characters. An empty audio reply is an error.
 */
export async function postForAudio(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
  label: string,
  apiKey: string,
): Promise<Buffer> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const bytes = await readReplyBytes(response);
  if (!response.ok) {
    const excerpt = maskSecrets(bytes.toString('utf8'), apiKey).slice(0, ERROR_EXCERPT_CHARS);
    throw new Error(`${label} failed (${response.status}): ${excerpt}`);
  }
  if (bytes.length === 0) throw new Error(`${label} returned no audio.`);
  return bytes;
}
