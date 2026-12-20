export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;
export function maskPrivateKeys(text: string): string;
export function maskHighConfidenceSecrets(text: string): string;
