/** Types of compress-savings-log.mjs (the TypeScript sources import it). */

/** One row of the savings log, as the hook writes it. Sizes are bytes; the text of a result is never in a row. */
export interface SavingsRow {
  ts: string;
  session: string | null;
  agent: string | null;
  tool: string | null;
  kind: string | null;
  rule: string | null;
  before: number;
  after: number;
  shadow: boolean;
}

export const SAVINGS_RETENTION_MS: number;

/** The path of the savings log under an OMC state root. */
export function savingsLogPath(stateRoot: string): string;

/** Appends rows; once a day rewrites the log without the rows older than the retention. A write error throws. */
export function appendSavingsRows(file: string, rows: object[], now?: number): void;

/** Prunes the stored originals under a compress directory once a day, also when no row is written. A missing directory has nothing to prune. */
export function pruneHomeOriginals(dir: string, now?: number): void;

/** The rows written at or after `sinceMs` (epoch milliseconds), in file order. A missing log has no rows. */
export function readSavingsRows(file: string, sinceMs: number): SavingsRow[];
