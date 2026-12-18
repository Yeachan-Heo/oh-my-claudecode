export const SAVINGS_RETENTION_MS: number;

/** The path of the savings log under an OMC state root. */
export function savingsLogPath(stateRoot: string): string;

/** Appends rows to the savings log under a lock; rows older than the retention are dropped. A write error throws. */
export function appendSavingsRows(file: string, rows: object[], now?: number): void;
