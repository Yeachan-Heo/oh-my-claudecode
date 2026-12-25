/** Types of read-gate-history.mjs (the TypeScript sources import it). */

export const HISTORY_ROWS: number;
export const HISTORY_BUDGET_MS: number;
export const POINTER_IDS: number;
export const HISTORY_BLOCK_BYTES: number;
export const HISTORY_CONTEXT_BYTES: number;

/** One observation of a file: `id` is the mem id that mem_get reads. */
export interface HistoryRow {
  id: string;
  ts: number;
  type: string;
  title: string;
}

/** Whether OMC_READ_GATE_HISTORY=1 and OMC_OBSERVATIONS=1 are both set. */
export function readGateHistoryOn(env?: NodeJS.ProcessEnv): boolean;

/** The observations of one file, newest first, or null (see read-gate-history.mjs). */
export function fileObservationRows(args: {
  omcRoot: string;
  absolutePath: string;
  env?: NodeJS.ProcessEnv;
  projectRoot?: string | null;
}): HistoryRow[] | null;

/** The timeline as text within `maxBytes`, or null when no row fits. */
export function timelineText(rows: ReadonlyArray<HistoryRow> | null | undefined, maxBytes: number): string | null;

/** Whether the timeline of a file was already added to this session's context. */
export function shownInSession(stateDir: string | undefined, sessionId: string, file: string): boolean;

/** Records that the timeline of a file was added to this session's context. */
export function markShownInSession(stateDir: string | undefined, sessionId: string, file: string): void;
