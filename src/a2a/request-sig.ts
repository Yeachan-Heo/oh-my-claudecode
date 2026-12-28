/**
 * Signatures of A2A requests and replies. A caller signs, with its ed25519 identity key, the method path, the SHA-256 of the body,
 * the public key of the instance it addresses (X-A2A-To) and the time it signs at (X-A2A-Time, milliseconds); the signature is
 * X-A2A-Sig. The server accepts a request only when the signature checks with the public key of the accepted peer that X-A2A-Peer
 * names, the addressee is this instance, and the time is inside SIGNATURE_WINDOW_MS. A knock has no addressee yet: X-A2A-To is empty.
 *
 * The server signs each reply with its own key over the request signature and the SHA-256 of the reply body (X-A2A-Reply-Sig),
 * so a reply binds to the one request it answers.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export const A2A_PATH = '/a2a/v1';
export const REPLY_SIGNATURE_HEADER = 'x-a2a-reply-sig';
/** How far a request time may be from now, either way, in milliseconds. */
export const SIGNATURE_WINDOW_MS = 5 * 60_000;

export interface RequestSignature {
  signature: string;
  recipient: string;
  time: string;
}

function digestOf(body: string): string {
  return createHash('sha256').update(body, 'utf8').digest('hex');
}

function requestBytes(path: string, body: string, recipient: string, time: string): Buffer {
  return Buffer.from(`POST\n${path}\n${digestOf(body)}\n${recipient}\n${time}`, 'utf8');
}

function replyBytes(request: string, body: string): Buffer {
  return Buffer.from(`REPLY\n${request}\n${digestOf(body)}`, 'utf8');
}

function privateKeyOf(privateKey: string) {
  return createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' });
}

function publicKeyOf(publicKey: string) {
  return createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
}

/**
 * The headers of one signed request from `identity` to `recipient`: its SPKI public key in base64, or '' for a knock. `now` is
 * the time the signature names, in milliseconds since the epoch.
 */
export function signedHeaders(
  identity: { name: string; privateKey: string },
  path: string,
  body: string,
  recipient: string,
  now: number = Date.now(),
): Record<string, string> {
  const time = String(now);
  return {
    'x-a2a-peer': identity.name,
    'x-a2a-to': recipient,
    'x-a2a-time': time,
    'x-a2a-sig': sign(null, requestBytes(path, body, recipient, time), privateKeyOf(identity.privateKey)).toString('base64'),
  };
}

/** Whether `request` is a valid signature of this body, addressed to `expectedRecipient`, at a time inside the window. */
export function verifyRequest(
  publicKey: string,
  path: string,
  body: string,
  request: RequestSignature,
  expectedRecipient: string,
  now: number = Date.now(),
): boolean {
  if (request.recipient !== expectedRecipient) return false;
  const time = Number(request.time);
  if (!Number.isFinite(time) || Math.abs(now - time) > SIGNATURE_WINDOW_MS) return false;
  try {
    const bytes = requestBytes(path, body, request.recipient, request.time);
    return verify(null, bytes, publicKeyOf(publicKey), Buffer.from(request.signature, 'base64'));
  } catch {
    return false;
  }
}

/** Base64 signature of a reply made with the server's PKCS8 key, bound to the request signature it answers. */
export function signReply(privateKey: string, request: string, body: string): string {
  return sign(null, replyBytes(request, body), privateKeyOf(privateKey)).toString('base64');
}

/** Whether `signature` is the reply signature of `body` to the request signed as `request`, under this SPKI public key. */
export function verifyReply(publicKey: string, request: string, body: string, signature: string): boolean {
  try {
    return verify(null, replyBytes(request, body), publicKeyOf(publicKey), Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
