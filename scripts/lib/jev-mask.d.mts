/** Mask the secrets in a text; see jev-mask.mjs for the rules. */
export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;

/** Replace the body of each private key block with `***`, keeping both header lines. */
export function maskPrivateKeys(text: string): string;
