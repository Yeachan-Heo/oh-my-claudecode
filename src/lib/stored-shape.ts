/** Checks for the JSON of stored files. Hooks load their readers from an install without node_modules, so no zod here. */
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_PATTERN.test(value);
}

/** Maps each element with check; null when the value is not an array or one element fails. */
export function arrayOf<T>(value: unknown, check: (item: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const item of value) {
    const checked = check(item);
    if (checked === null) return null;
    out.push(checked);
  }
  return out;
}
