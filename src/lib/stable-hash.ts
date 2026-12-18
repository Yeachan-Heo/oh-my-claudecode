/**
 * Stable JSON text and its sha256 digest. The same value always gives the same text, so a digest of it can be compared
 * across runs. Used by `omc capabilities` (lockfile digests) and `omc policy` (attestation hashes).
 */

import { createHash } from 'crypto';

/** Sorts object keys recursively; array order is kept. */
export function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJson);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortJson(entry)]),
    );
  }
  return value;
}

/** JSON text with sorted object keys and two-space indentation. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortJson(value), null, 2);
}

/** Hex sha256 digest of a string (UTF-8). */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
