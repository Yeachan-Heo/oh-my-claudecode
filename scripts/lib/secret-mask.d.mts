export const SECRET_MASK: string;

/** Entries without a stored value (1Password items) contribute nothing. */
export function secretMaskLiterals(entries: readonly { value?: string }[]): string[];
export function maskSecretLiterals(text: string, literals: readonly string[]): string;
export function maskSecretLiterals(
  text: string,
  literals: readonly string[],
  options: { deadline?: number },
): string | null;
export function secretLiteralParts(text: string, literals: readonly string[]): Array<[number, number, string]>;
export function secretLiteralParts(
  text: string,
  literals: readonly string[],
  options: { deadline?: number },
): Array<[number, number, string]> | null;
export function maskStoredSecretsWith(
  text: string,
  literals: readonly string[],
  masker: (text: string, options?: { extraParts?: ReadonlyArray<readonly [number, number, string]> }) => string,
): string;
