/** Types of observation-store.mjs (the TypeScript sources import it). */

/** An open events database. Opaque: use it only through the functions below. */
export interface EventsDb {
  close(): void;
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

/** The text that says why the observation store is off, or null. */
export function observationStoreUnavailableReason(): string | null;

/** Whether OMC_OBSERVATIONS=1 is set. */
export function observationsOn(env?: NodeJS.ProcessEnv): boolean;

/** The observer calls allowed per session. */
export function observerMaxCalls(env?: NodeJS.ProcessEnv): number;

/** The events database of an OMC state root. */
export function eventsDbPath(omcRoot: string): string;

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

/** Observations whose `files` list has `file` as one entry, newest first. */
export function observationRowsForFile(db: EventsDb, file: string, limit?: number): ObservationRow[];

/** Stores one observation and returns its id. */
export function insertObservation(
  db: EventsDb,
  session: string,
  ts: number,
  observation: { type: string; title: string; narrative?: string; files?: string; concepts?: string },
): number;

/** The mem id of a row of the mem index: the first 10 hex digits of the SHA-1 of `<kind>:<reference>:<position>`. */
export function memRowId(kind: string, reference: string, position: number): string;

/** The 12 hex digit hash of a project root that scopes mem rows to one project. */
export function projectMemHash(projectRoot: string): string;

/** The mem row kind of a project source: `<kind>-<project hash>`. */
export function projectMemKind(projectRoot: string, kind: string): string;

/** The mem id of a row of a project source, scoped by the hash of the project root. */
export function projectMemRowId(projectRoot: string, kind: string, reference: string, position: number): string;

/** Summaries, newest first. */
export function summaryRows(db: EventsDb, limit?: number): SummaryRow[];

/** Cleans text before it is stored: private blocks are removed, then credentials are masked. */
export function sanitizeText(text: unknown): string;

/** Stores one observation (its text is cleaned first) and returns its row id. */
export function insertObservation(
  db: EventsDb,
  session: string,
  ts: number,
  observation: { type: string; title: string; narrative?: string; files?: string; concepts?: string },
): number;

/** Stores one summary (its text is cleaned first) and returns its row id. */
export function insertSummary(
  db: EventsDb,
  session: string,
  ts: number,
  summary: { investigated: string; learned: string; completed: string; notes: string },
): number;
