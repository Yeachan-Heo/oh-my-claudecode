/**
 * Stable JSON text and its sha256 digest. The same value always gives the same text, so a digest of it can be compared
 * across runs. Used by `omc capabilities` (lockfile digests) and `omc policy` (attestation hashes).
 */
import { createHash } from 'crypto';
function compareKeys(a, b, order) {
    if (order === 'code-unit')
        return a < b ? -1 : a > b ? 1 : 0;
    return a.localeCompare(b);
}
/** Sorts object keys recursively; array order is kept. */
export function sortJson(value, order = 'locale') {
    if (Array.isArray(value)) {
        return value.map((entry) => sortJson(entry, order));
    }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value)
            .sort(([a], [b]) => compareKeys(a, b, order))
            .map(([key, entry]) => [key, sortJson(entry, order)]));
    }
    return value;
}
/** JSON text with sorted object keys and two-space indentation. */
export function stableStringify(value, order = 'locale') {
    return JSON.stringify(sortJson(value, order), null, 2);
}
/** Hex sha256 digest of a string (UTF-8). */
export function sha256(value) {
    return createHash('sha256').update(value).digest('hex');
}
