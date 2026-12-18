export const SECRET_MASK: string;

export function secretMaskLiterals(entries: readonly { value: string; [key: string]: unknown }[]): string[];
export function maskSecretLiterals(text: string, literals: readonly string[]): string;
