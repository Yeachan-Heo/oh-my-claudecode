/**
 * Signing of a challenged evidence bundle with an Ed25519 key. Before signing, the evidence is collected again from
 * GitHub and must have the same digest. The signature covers the canonical message of the challenge fields.
 */

import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { appendNonceState, CHALLENGE_TTL_S, nonceState, type Challenge } from './challenge.js';
import { collectCiBundle } from './collect.js';
import { readBundle, sealBundle, type CiBundle } from './bundle.js';
import { canonicalJson, CiEvidenceError, isRecord } from './canonical.js';
import type { CiPolicy } from './policy.js';

function refuse(message: string): never {
  throw new CiEvidenceError(`ci sign: ${message}`);
}

/** The bytes the signature covers: the challenge fields that bind the evidence, the nonce included. */
export function signedMessage(challenge: Pick<Challenge, 'nonce' | 'artifact_sha256' | 'commit' | 'run_id' | 'attempt'>): Buffer {
  const { nonce, artifact_sha256, commit, run_id, attempt } = challenge;
  return Buffer.from(canonicalJson({ nonce, artifact_sha256, commit, run_id, attempt }), 'utf8');
}

export function readChallenge(text: string): Challenge {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new CiEvidenceError('ci challenge: not valid JSON');
  }
  if (
    !isRecord(raw) || raw.v !== 1 || typeof raw.nonce !== 'string' || !/^[0-9a-f]{64}$/.test(raw.nonce)
    || typeof raw.artifact_sha256 !== 'string' || typeof raw.commit !== 'string'
    || typeof raw.run_id !== 'number' || typeof raw.attempt !== 'number'
    || typeof raw.issued_at !== 'string' || typeof raw.ttl_s !== 'number'
  ) {
    throw new CiEvidenceError('ci challenge: malformed');
  }
  return raw as unknown as Challenge;
}

export function loadSigningKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    refuse('the signing key is not a PEM private key');
  }
  if (key.asymmetricKeyType !== 'ed25519') refuse('the signing key is not Ed25519');
  return key;
}

export interface SignInput {
  bundle: CiBundle;
  challenge: Challenge;
  privateKey: KeyObject;
  policy: CiPolicy;
  omcRoot: string;
  now: number;
  /** The gh executable used for the fresh collection; the default looks it up on PATH. */
  ghBinary?: string;
}

/**
 * Signs the challenge for the bundle. Refuses a challenge that does not match the bundle, has expired, was not issued
 * here, or was already used; refuses when a fresh collection does not reproduce the bundle digest. Marks the nonce used.
 * Returns the canonical signed record: the challenge fields plus the base64 signature.
 */
export function signChallenge({ bundle, challenge, privateKey, policy, omcRoot, now, ghBinary }: SignInput): string {
  if (
    challenge.artifact_sha256 !== bundle.artifact_sha256 || challenge.commit !== bundle.commit
    || challenge.run_id !== bundle.run_id || challenge.attempt !== bundle.attempt
  ) {
    refuse('the challenge does not match the bundle');
  }
  if (now - Date.parse(challenge.issued_at) > CHALLENGE_TTL_S * 1000) refuse('the challenge has expired');
  const state = nonceState(omcRoot, challenge.nonce);
  if (state === undefined) refuse('the challenge was not issued by this state directory');
  if (state === 'used') refuse('challenge already used');
  const fresh = readBundle(sealBundle(collectCiBundle(policy, bundle.run_id, bundle.attempt, now, ghBinary)));
  if (fresh.artifact_sha256 !== bundle.artifact_sha256) refuse('a fresh collection does not reproduce the bundle digest');
  appendNonceState(omcRoot, challenge.nonce, 'used', new Date(now).toISOString());
  const signature = sign(null, signedMessage(challenge), privateKey).toString('base64');
  return canonicalJson({ ...challenge, signature });
}
