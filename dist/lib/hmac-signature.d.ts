/**
 * Checks an `X-Hub-Signature-256`-style header: `sha256=<hex HMAC-SHA256 of the raw body>`. Used by the factory listener
 * and by the WhatsApp Cloud webhook; both compare in constant time and reject any other scheme.
 */
export declare function verifySignature(secret: string, rawBody: string, signatureHeader: string | undefined): boolean;
