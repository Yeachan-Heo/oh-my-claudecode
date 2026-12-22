/** Masks secrets in text: URL credentials, flags and fields that name a secret, and token prefixes. Text in, masked text out. */
export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;
