export const SECRET_MASK: string;

/** Entries without a stored value (1Password items) contribute nothing. */
export function secretMaskLiterals(entries: readonly { value?: string }[]): string[];
export function maskSecretLiterals(text: string, literals: readonly string[]): string;
export function secretLiteralParts(text: string, literals: readonly string[]): Array<[number, number, string]>;
