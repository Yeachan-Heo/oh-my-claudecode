import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Checks an `X-Hub-Signature-256`-style header: `sha256=<hex HMAC-SHA256 of the raw body>`. Used by the factory listener
 * and by the WhatsApp Cloud webhook; both compare in constant time and reject any other scheme.
 */
export function verifySignature(secret: string, rawBody: string, signatureHeader: string | undefined): boolean {
  if (!signatureHeader?.startsWith('sha256=')) return false;
  const provided = signatureHeader.slice('sha256='.length);
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided, 'utf8'), Buffer.from(expected, 'utf8'));
}
