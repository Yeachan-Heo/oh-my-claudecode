export const WITHHELD_MARKER: string;
export const REDACT_BUDGET_MS: number;
export const NO_REPLACE: Set<string>;

/** The value a memory tool stores: masked with the tool-output profile, which keeps the shape of the value; throws when a part was not scanned. */
export function maskForStorage<T>(value: T, budgetMs?: number): T;

export interface RedactResult {
  changed: boolean;
  value: unknown;
  unscanned: number;
  chars: number;
}

/** Masks the text leaves of a tool result; `unscanned` counts the characters withheld when the time runs out. */
export function redactToolResponse(
  toolName: string,
  toolResponse: unknown,
  options?: { budgetMs?: number; literals?: readonly string[]; patterns?: boolean },
): RedactResult;

export function appendRedactRows(file: string, rows: object[]): void;
