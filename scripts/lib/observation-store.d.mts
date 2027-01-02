/** Types of observation-store.mjs (the TypeScript sources import it). */

/** An open events database. Opaque: use it only through the functions below. */
export interface EventsDb {
  close(): void;
  prepare(sql: string): { run(...params: unknown[]): { lastInsertRowid?: number | bigint } };
}

export interface ObservationRow {
  id: number;
  session: string;
  /** Milliseconds since the epoch. */
  ts: number;
  type: string;
  title: string;
  narrative: string;
  files: string;
  concepts: string;
}

export interface SummaryRow {
  id: number;
  session: string;
  ts: number;
  investigated: string;
  learned: string;
  completed: string;
  notes: string;
}

export type SummaryProducer = 'observer' | 'extract';

/** One session of sessionSummaryRows: its observer batches and its extract, as one result. */
export interface SessionSummaryRow {
  id: number;
  session: string;
  producer: SummaryProducer;
  checkout: string;
  /** Milliseconds since the epoch. */
  ts: number;
  /** The observer batches of the session, oldest first. */
  batches: Array<{ id: number; ts: number; investigated: string; learned: string; completed: string; notes: string }>;
  /** The extract of the session, or '' when it has none. */
  extract: string;
}

export interface SessionSummaryAccess {
  allowed: boolean;
  owner: SummaryProducer | null;
  deleted: boolean;
}

/** The text that says why the observation store is off, or null. */
export function observationStoreUnavailableReason(): string | null;

/** Whether OMC_OBSERVATIONS=1 is set. */
export function observationsOn(env?: NodeJS.ProcessEnv): boolean;

/** The observer calls allowed per session. */
export function observerMaxCalls(env?: NodeJS.ProcessEnv): number;

/** The events database of an OMC state root. */
export function eventsDbPath(omcRoot: string): string;

/** The 10-character row id of an observation or summary row of the events database at `reference`. */
export function memRowId(kind: string, reference: string, rowId: number): string;

/** Opens the events database, or null when the store is off or (with create false) the file is missing. */
export function openEvents(omcRoot: string, options?: { create?: boolean }): EventsDb | null;

/** Opens an events database by its file path; see openEvents. */
export function openEventsFile(file: string, options?: { create?: boolean }): EventsDb | null;

export function closeEvents(db: EventsDb | null): void;

/** Writes a consistent copy of the events database at `file` to `target` (VACUUM INTO, read-only). The target must not exist. */
export function vacuumEventsInto(file: string, target: string): void;
/** One captured tool event, as stored in the events table. */
export interface ObservationEvent {
  session: string;
  ts: number;
  tool: string;
  paths: string | null;
  command: string | null;
  exit_code: number | null;
  result_tail: string;
}

/** Stores one captured tool event (no dedupe: the caller decides). */
export function appendEvent(db: EventsDb, event: ObservationEvent): void;

/** Observations, newest first. */
export function observationRows(db: EventsDb, limit?: number): ObservationRow[];

/** Observations, newest first, at most `limit`, without the rows of the sessions that `isOff` names. `isOff` is asked once per session. */
export function observationRowsOnRecord(db: EventsDb, limit: number, isOff: (session: string) => boolean): ObservationRow[];

/** Observations whose `files` list has one of `files` as one entry, newest first, at most `limit`, without the rows of the sessions that `isOff` names. */
export function observationRowsForFile(
  db: EventsDb,
  files: string[],
  limit: number,
  isOff: (session: string) => boolean,
): ObservationRow[];

/** Observer summaries (one row per batch), newest first. An extract is not here. */
export function summaryRows(db: EventsDb, limit?: number): SummaryRow[];

/**
 * One result per session, newest first, at most `limit` sessions: its observer batches and its extract. `sessions` keeps only the named sessions,
 * and `isOff` (asked once per session) leaves out the off-record ones. Both run before `limit`.
 */
export function sessionSummaryRows(
  db: EventsDb,
  options?: { limit?: number; sessions?: readonly string[] | null; isOff?: (session: string) => boolean },
): SessionSummaryRow[];

/**
 * Whether `producer` may write summaries of a session: the first producer that writes a session owns it, and a deleted session takes no writes.
 * A caller that would call the model for a summary checks this first and skips the call when `allowed` is false.
 */
export function sessionSummaryAccess(db: EventsDb, session: string, producer: SummaryProducer): SessionSummaryAccess;

/**
 * Deletes the summaries of a session (its observer batches and its extract) and marks it deleted at `ts`: a later import or summary of it is refused.
 * The raw file of the session and the project's summary file belong to the caller.
 */
export function deleteSessionSummary(db: EventsDb, session: string, ts?: number): void;

/**
 * Deletes the extract of a session and marks it deleted at `ts`, on the same rules as deleteSessionSummary. The observer batches of the session
 * stay in `summaries`. The raw file of the session belongs to the caller.
 */
export function deleteSessionExtract(db: EventsDb, session: string, ts?: number): void;

/** Cleans text before it is stored: private blocks are removed, then credentials are masked. */
export function sanitizeText(text: unknown): string;

/** Failed observer calls of a session since its last answered call. */
export function failuresUsed(db: EventsDb, session: string): number;

/** Counts one failed observer call for a session. */
export function addFailure(db: EventsDb, session: string, retryAt: number): void;
export function failureRetryAt(db: EventsDb, session: string): number;

/** Clears the failed calls of a session: after an answered call, or when its events are dropped. */
export function clearFailures(db: EventsDb, session: string): void;

/** Records that a session has ended (the SessionEnd hook). The observer then processes its partial batch. */
export function markSessionEnded(db: EventsDb, session: string): void;

/** Removes the end of a session: a resumed session is live again. */
export function unmarkSessionEnded(db: EventsDb, session: string): void;

/** Whether the SessionEnd hook recorded the end of a session. */
export function isSessionEnded(db: EventsDb, session: string): boolean;

/** Unprocessed events of a session. */
export function pendingCount(db: EventsDb, session: string): number;

/** Time of the newest event of a session, processed or not, or 0. */
export function lastEventTime(db: EventsDb, session: string): number;

/** Stores one observation and returns its id. Fields are cleaned first. */
export function insertObservation(
  db: EventsDb,
  session: string,
  ts: number,
  observation: { type: string; title: string; narrative?: string; files?: string; concepts?: string },
): number;

/**
 * Stores one observer summary (its text is cleaned first) and returns its row id. `checkout` is the working directory of the session. Returns
 * null, and stores nothing, when another producer owns the session or it was deleted.
 */
export function insertSummary(
  db: EventsDb,
  session: string,
  ts: number,
  summary: { investigated: string; learned: string; completed: string; notes: string },
  checkout?: string,
): number | null;

/**
 * Stores the extract of one session in its session record, replacing the extract already there. Returns true when the record was created or
 * changed, and false when another producer owns the session or it was deleted.
 */
export function upsertExtract(db: EventsDb, session: string, ts: number, checkout: string, text: string): boolean;
