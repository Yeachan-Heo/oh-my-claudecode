/** Types of the secret mask (scripts/lib/jev-mask.mjs), used by the session coordinator. */

/** Replaces secret values in a text with `***`. */
export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;
