/**
 * Agent card signatures (A2A v1.0 section 8.4): each `signatures[]` entry is a
 * compact JWS whose payload is the card without `signatures`, canonicalized with
 * JSON Canonicalization Scheme (RFC 8785).
 *
 * The official a2a-sdk canonicalizes a slightly different value: it drops empty
 * values (null, "", [], {}) before canonicalizing. A probe against SDK-signed
 * cards showed that the literal form rejects a card with `"capabilities": {}`
 * that the SDK signed. So a signature is accepted over either byte string. Both
 * bind the same non-empty content, because the second one only removes values
 * that carry none.
 *
 * Env: OMC_A2A_TRUSTED_SIGNERS names a JWKS file. Set it, and a card that has
 * signatures is accepted when at least one of them verifies against it; the
 * others are not required to verify. A card whose signatures were removed is
 * accepted unless OMC_A2A_REQUIRE_CARD_SIGNATURE=1, which also refuses a card
 * with no signature. Without the trusted set nothing is checked. The jku header
 * is not followed: keys come only from the local file.
 */

import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'crypto';
import { readFileSync } from 'fs';

const ALGORITHMS = new Set(['ES256', 'EdDSA', 'RS256']);
const PUBLIC_JWK_MEMBERS = ['kty', 'crv', 'x', 'y', 'n', 'e'] as const;

interface TrustedKey {
  kid: string;
  jwk: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Key ordering and number and string forms follow RFC 8785. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The SDK's normalization: drop null, "", [] and {} at every depth. undefined means "removed". */
function withoutEmptyValues(value: unknown): unknown {
  if (value === null || value === '') return undefined;
  if (Array.isArray(value)) {
    const kept = value.map(withoutEmptyValues).filter((item) => item !== undefined);
    return kept.length > 0 ? kept : undefined;
  }
  if (isRecord(value)) {
    const kept: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const cleaned = withoutEmptyValues(item);
      if (cleaned !== undefined) kept[key] = cleaned;
    }
    return Object.keys(kept).length > 0 ? kept : undefined;
  }
  return value;
}

function loadTrustedKeys(file: string): TrustedKey[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`OMC_A2A_TRUSTED_SIGNERS: ${file} is not a readable JSON file`);
  }
  const keys = isRecord(parsed) && Array.isArray(parsed.keys) ? parsed.keys : undefined;
  if (!keys) throw new Error(`OMC_A2A_TRUSTED_SIGNERS: ${file} must be a JWKS with a "keys" array`);
  const trusted: TrustedKey[] = [];
  for (const key of keys) {
    if (!isRecord(key) || typeof key.kid !== 'string' || typeof key.kty !== 'string') continue;
    const jwk: Record<string, string> = {};
    for (const member of PUBLIC_JWK_MEMBERS) {
      const value = key[member];
      if (typeof value === 'string') jwk[member] = value;
    }
    trusted.push({ kid: key.kid, jwk });
  }
  return trusted;
}

/** The key must be of the type the algorithm needs, so a key cannot be used with another algorithm. */
function verifyJws(alg: string, key: KeyObject, input: Buffer, signature: Buffer): boolean {
  if (alg === 'ES256') {
    return (
      key.asymmetricKeyType === 'ec' &&
      key.asymmetricKeyDetails?.namedCurve === 'prime256v1' &&
      cryptoVerify('sha256', input, { key, dsaEncoding: 'ieee-p1363' }, signature)
    );
  }
  if (alg === 'EdDSA') {
    return key.asymmetricKeyType === 'ed25519' && cryptoVerify(null, input, key, signature);
  }
  if (alg === 'RS256') {
    return key.asymmetricKeyType === 'rsa' && cryptoVerify('sha256', input, key, signature);
  }
  return false;
}

function verifySignature(
  entry: unknown,
  payloads: string[],
  keys: TrustedKey[],
): boolean {
  if (!isRecord(entry) || typeof entry.protected !== 'string' || typeof entry.signature !== 'string') return false;
  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(entry.protected, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (!isRecord(header) || typeof header.alg !== 'string' || typeof header.kid !== 'string') return false;
  if (!ALGORITHMS.has(header.alg)) return false;
  const trusted = keys.find((key) => key.kid === header.kid);
  if (!trusted) return false;
  const signature = Buffer.from(entry.signature, 'base64url');
  try {
    const key = createPublicKey({ key: trusted.jwk, format: 'jwk' });
    return payloads.some((payload) => {
      const input = Buffer.from(`${entry.protected}.${Buffer.from(payload, 'utf8').toString('base64url')}`, 'utf8');
      return verifyJws(header.alg as string, key, input, signature);
    });
  } catch {
    return false;
  }
}

/**
 * Check the card's signatures against OMC_A2A_TRUSTED_SIGNERS. Throws when the
 * check is on and fails. Does nothing when OMC_A2A_TRUSTED_SIGNERS is unset.
 */
export function verifyAgentCardSignature(card: unknown, env: NodeJS.ProcessEnv): void {
  const trustedSigners = env.OMC_A2A_TRUSTED_SIGNERS?.trim();
  const required = env.OMC_A2A_REQUIRE_CARD_SIGNATURE === '1';
  if (!trustedSigners) {
    if (required) throw new Error('OMC_A2A_REQUIRE_CARD_SIGNATURE=1 needs OMC_A2A_TRUSTED_SIGNERS to name the keys');
    return;
  }
  if (!isRecord(card)) throw new Error('the agent card is not a JSON object');
  const signatures = Array.isArray(card.signatures) ? card.signatures : [];
  if (signatures.length === 0) {
    if (required) throw new Error('the agent card has no signature and OMC_A2A_REQUIRE_CARD_SIGNATURE=1 requires one');
    return;
  }

  const body = Object.fromEntries(Object.entries(card).filter(([name]) => name !== 'signatures'));
  const payloads = [canonicalJson(body), canonicalJson(withoutEmptyValues(body) ?? {})];
  const keys = loadTrustedKeys(trustedSigners);
  if (!signatures.some((entry) => verifySignature(entry, payloads, keys))) {
    throw new Error('No valid signature on the agent card: none verifies against OMC_A2A_TRUSTED_SIGNERS');
  }
}
