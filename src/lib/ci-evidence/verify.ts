/**
 * Verification of a signed evidence record against its bundle and the public key: the bundle digest, the record fields
 * that bind it, and the Ed25519 signature over the canonical message of those fields.
 */

import { createPublicKey, verify } from 'node:crypto';
import { readBundle } from './bundle.js';
import { CiEvidenceError, isRecord } from './canonical.js';
import { readChallenge, signedMessage } from './sign.js';

function refuse(message: string): never {
  throw new CiEvidenceError(`ci verify: ${message}`);
}

/** Throws when the signed record does not verify for the bundle; returns normally when it does. */
export function verifySignedEvidence(bundleText: string, signedText: string, publicKeyPem: string): void {
  const bundle = readBundle(bundleText);
  const challenge = readChallenge(signedText);
  const record: unknown = JSON.parse(signedText);
  if (!isRecord(record) || typeof record.signature !== 'string') refuse('the signed record has no signature');
  if (
    challenge.artifact_sha256 !== bundle.artifact_sha256 || challenge.commit !== bundle.commit
    || challenge.run_id !== bundle.run_id || challenge.attempt !== bundle.attempt
  ) {
    refuse('the signed record does not name this bundle');
  }
  const signature = Buffer.from(record.signature, 'base64');
  if (signature.length !== 64) refuse('the signature is not 64 bytes');
  let key: ReturnType<typeof createPublicKey>;
  try {
    key = createPublicKey(publicKeyPem);
  } catch {
    refuse('the public key is not a PEM public key');
  }
  if (key.asymmetricKeyType !== 'ed25519') refuse('the public key is not Ed25519');
  if (!verify(null, signedMessage(challenge), key, signature)) refuse('the signature does not verify');
}
