export const SECRET_STORE_UNREADABLE_NOTICE: string;

export function loadSecretLiterals(toolInput?: unknown, budgetMs?: number): { literals: string[]; notice: string; withheld: string };
export function withheldResponse(response: unknown, notice: string): unknown;
export function withheldCallData<T>(data: T, notice: string): T;
export function maskStoredSecretsWith(
  text: string,
  literals: readonly string[],
  masker: (text: string, options?: { extraParts?: ReadonlyArray<readonly [number, number, string]> }) => string,
): string;
export function maskStoredSecretsIn<T>(value: T, literals: readonly string[]): T;
export function maskStoredSecretsJson(value: unknown, literals: readonly string[]): string | undefined;
export function maskedCallData<T>(data: T, literals: readonly string[]): T;
