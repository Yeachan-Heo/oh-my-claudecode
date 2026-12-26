export const SECRET_STORE_UNREADABLE_NOTICE: string;

export function loadSecretLiterals(): { literals: string[]; notice: string };
export function maskStoredSecretsIn<T>(value: T, literals: readonly string[]): T;
export function maskStoredSecretsJson(value: unknown, literals: readonly string[]): string | undefined;
export function maskedCallData<T>(data: T, literals: readonly string[]): T;
