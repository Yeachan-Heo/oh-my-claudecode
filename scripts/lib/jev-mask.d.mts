/**
 * Secret masking shared by the Jev pipeline and the session import (jev-mask.mjs).
 * Both functions are pure: they return the masked text and never read or write anything.
 */

/** Mask secrets in `text`. With `keepGitHashes`, a 40 or 64 hex digit git commit hash is kept. */
export function maskSecrets(
  text: string,
  options?: { keepGitHashes?: boolean; extraParts?: ReadonlyArray<readonly [number, number, string]> },
): string;

/** Mask only the body of private key blocks (PEM, PGP and SSH2), keeping both header lines. */
export function maskPrivateKeys(text: string): string;

/**
 * Mask a value written on another line than the name that marks it as secret. `name` is the test of a name line;
 * without it any secret keyword counts.
 */
export function maskSplitValues(text: string, name?: RegExp): string;
export const SPLIT_BREAK: RegExp;

/** The narrow profile for tool results: only values that are secrets with high confidence; ordinary text is unchanged. */
export function maskHighConfidenceSecrets(
  text: string,
  options?: { extraParts?: ReadonlyArray<readonly [number, number, string]> },
): string;

/** The spans in `text` that maskHighConfidenceSecrets hides, in the coordinates of the original text. */
export function highConfidenceSecretParts(text: string): Array<[number, number, string]>;
