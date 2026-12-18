/**
 * Signature of an A2A request. The caller signs the method, the path and the SHA-256 of the body with its ed25519 identity
 * key; the server checks it with the public key of the accepted peer that the X-A2A-Peer header names.
 */

import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

export const A2A_PATH = '/a2a/v1';

function signedBytes(path: string, body: string): Buffer {
  const digest = createHash('sha256').update(body, 'utf8').digest('hex');
  return Buffer.from(`POST\n${path}\n${digest}`, 'utf8');
}

/** Base64 signature of a request, made with the identity's PKCS8 DER private key (base64). */
export function signRequest(privateKey: string, path: string, body: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  return sign(null, signedBytes(path, body), key).toString('base64');
}

/** Whether `signature` is the signature of this request under the SPKI DER public key (base64). */
export function verifyRequest(publicKey: string, path: string, body: string, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    return verify(null, signedBytes(path, body), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
