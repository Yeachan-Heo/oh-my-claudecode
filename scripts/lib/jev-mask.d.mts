/** Types of jev-mask.mjs (the TypeScript sources import it). */

/**
 * Masks secret values in `text` (private keys, URL credentials, headers, flags, token prefixes, assignments). Returns the
 * masked text; `keepGitHashes` keeps hexadecimal commit hashes readable.
 */
export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;
