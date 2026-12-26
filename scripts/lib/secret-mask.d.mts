export const SECRET_MASK: string;

export function secretMaskLiterals(entries: readonly { value: string }[]): string[];
export function maskSecretLiterals(text: string, literals: readonly string[]): string;
export function secretLiteralParts(text: string, literals: readonly string[]): Array<[number, number, string]>;
