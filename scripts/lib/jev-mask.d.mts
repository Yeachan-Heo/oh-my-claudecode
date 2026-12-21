/**
 * Secret masking shared by the Jev pipeline and the session import (jev-mask.mjs).
 * Both functions are pure: they return the masked text and never read or write anything.
 */

/** Mask secrets in `text`. With `keepGitHashes`, a 40 or 64 hex digit git commit hash is kept. */
export function maskSecrets(text: string, options?: { keepGitHashes?: boolean }): string;

/** Mask only the body of private key blocks (PEM, PGP and SSH2), keeping both header lines. */
export function maskPrivateKeys(text: string): string;

/** Mask the narrow profile for tool results: key blocks, URL credentials, auth headers, bearer tokens, token prefixes and credential assignments. */
export function maskHighConfidenceSecrets(text: string): string;
