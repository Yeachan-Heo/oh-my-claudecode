/**
 * Stable JSON text and its sha256 digest. The same value always gives the same text, so a digest of it can be compared
 * across runs. Used by `omc capabilities` (lockfile digests) and `omc policy` (attestation hashes).
 */
/**
 * How object keys are ordered. `locale` (the default, used by the capabilities lockfile) follows the process locale,
 * so its digests can differ between machines. `code-unit` orders by UTF-16 code unit and is the same everywhere.
 */
export type KeyOrder = 'locale' | 'code-unit';
/** Sorts object keys recursively; array order is kept. */
export declare function sortJson(value: unknown, order?: KeyOrder): unknown;
/** JSON text with sorted object keys and two-space indentation. */
export declare function stableStringify(value: unknown, order?: KeyOrder): string;
/** Hex sha256 digest of a string (UTF-8). */
export declare function sha256(value: string): string;
