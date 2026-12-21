/**
 * Stable JSON text and its sha256 digest. The same value always gives the same text, so a digest of it can be compared
 * across runs. Used by `omc capabilities` (lockfile digests) and `omc policy` (attestation hashes).
 */

import { createHash } from 'crypto';

/**
 * How object keys are ordered. `locale` (the default, used by the capabilities lockfile) follows the process locale,
 * so its digests can differ between machines. `code-unit` orders by UTF-16 code unit and is the same everywhere.
 */
export type KeyOrder = 'locale' | 'code-unit';

function compareKeys(a: string, b: string, order: KeyOrder): number {
  if (order === 'code-unit') return a < b ? -1 : a > b ? 1 : 0;
  return a.localeCompare(b);
}

/** Sorts object keys recursively; array order is kept. */
export function sortJson(value: unknown, order: KeyOrder = 'locale'): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => sortJson(entry, order));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => compareKeys(a, b, order))
        .map(([key, entry]) => [key, sortJson(entry, order)]),
    );
  }
  return value;
}

/** JSON text with sorted object keys and two-space indentation. */
export function stableStringify(value: unknown, order: KeyOrder = 'locale'): string {
  return JSON.stringify(sortJson(value, order), null, 2);
}

/** Hex sha256 digest of a string (UTF-8). */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
