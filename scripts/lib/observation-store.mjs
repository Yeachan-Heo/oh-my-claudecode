/**
 * Observation queue and observation store of one project: `<omcRoot>/state/observations/events.db` on better-sqlite3 (an
 * optional dependency, loaded on first use like the FTS index). Capture writes the raw tool events into `events`; the observer
 * turns batches of them into `observations` and `summaries`, and the FTS index (fts-store.mjs) is built from these tables.
 * Text that is stored is cleaned first: private blocks are removed and credentials are masked (sanitizeText).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { stripPrivate } from './private-tags.mjs';
import { providerLib } from './provider-lib.mjs';

const require = createRequire(import.meta.url);
const { mask } = providerLib('redact.cjs');

export const EVENTS_FILE = 'events.db';
export const DEFAULT_MAX_CALLS = 10;
export const BATCH_EVENTS = 20;
export const COMMAND_CHARS = 300;
export const RESULT_TAIL_CHARS = 300;
// The result text read before it is masked and cut to RESULT_TAIL_CHARS: a few kilobytes, so a large output is not processed whole.
export const RESULT_READ_CHARS = 4096;
// Processed events are kept this long, then removed by the observer.
export const PROCESSED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// The first line of every prompt of the observer. The transcript extraction of auto memory skips transcripts that start with it.
export const OBSERVER_LINE = '[OMC OBSERVER]';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,
  paths TEXT,
  command TEXT,
  exit_code INTEGER,
  result_tail TEXT,
  processed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS events_pending ON events (processed, session, id);
CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  narrative TEXT NOT NULL,
  files TEXT NOT NULL,
  concepts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS observations_ts ON observations (ts, id);
CREATE TABLE IF NOT EXISTS summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  ts INTEGER NOT NULL,
  investigated TEXT NOT NULL,
  learned TEXT NOT NULL,
  completed TEXT NOT NULL,
  notes TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

let engine = null;

function loadEngine() {
  if (engine) return engine;
  try {
    engine = { Database: require('better-sqlite3'), reason: null };
  } catch (error) {
    engine = { Database: null, reason: error?.message ?? String(error) };
  }
  return engine;
}

/** Why the observation store is off (a text for the user), or null when it works. */
export function observationStoreUnavailableReason() {
  const { Database, reason } = loadEngine();
  return Database ? null : `better-sqlite3 cannot be loaded (${reason}); run: npm rebuild better-sqlite3`;
}

/** Whether the observation switch (OMC_OBSERVATIONS=1) is on. */
export function observationsOn(env = process.env) {
  return String(env.OMC_OBSERVATIONS ?? '').trim() === '1';
}

/** Observer calls allowed per session (OMC_OBSERVER_MAX_CALLS, a non-negative integer; default 10). */
export function observerMaxCalls(env = process.env) {
  const raw = String(env.OMC_OBSERVER_MAX_CALLS ?? '').trim();
  if (raw === '') return DEFAULT_MAX_CALLS;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_CALLS;
}

/** The directory of the observation files under the OMC state root. */
export function observationsDir(omcRoot) {
  return join(omcRoot, 'state', 'observations');
}

/** The events database of a project. */
export function eventsDbPath(omcRoot) {
  return join(observationsDir(omcRoot), EVENTS_FILE);
}

/**
 * The id of a row in the mem index: the first 10 hex digits of the SHA-1 of `<kind>:<reference>:<position>`. The same rule
 * as the mem source rows (src/features/mem-search), so an id shown to the model is the id that mem_get reads.
 */
export function memRowId(kind, reference, position) {
  return createHash('sha1').update(`${kind}:${reference}:${position}`).digest('hex').slice(0, 10);
}

/** The 12 hex digit hash of a project root that scopes mem rows to one project. */
export function projectMemHash(projectRoot) {
  return createHash('sha256').update(resolve(projectRoot)).digest('hex').slice(0, 12);
}

/** The mem row kind of a project source: `<kind>-<project hash>`. */
export function projectMemKind(projectRoot, kind) {
  return `${kind}-${projectMemHash(projectRoot)}`;
}

/** The mem id of a row of a project source, scoped by the hash of the project root. */
export function projectMemRowId(projectRoot, kind, reference, position) {
  return memRowId(projectMemKind(projectRoot, kind), reference, position);
}

/**
 * Opens the events database file, creating it unless `create` is false. Returns null when better-sqlite3 cannot be loaded, or
 * when the file is missing and `create` is false. Throws when the directory cannot be created.
 */
export function openEventsFile(file, { create = true } = {}) {
  const { Database } = loadEngine();
  if (!Database) return null;
  if (!create && !existsSync(file)) return null;
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 2000');
  db.exec(SCHEMA);
  return db;
}

/** The events database of an OMC state root; see openEventsFile. */
export function openEvents(omcRoot, options = {}) {
  return openEventsFile(eventsDbPath(omcRoot), options);
}

export function closeEvents(db) {
  if (db) db.close();
}

/**
 * Writes a consistent copy of the events database at `file` to `target` with VACUUM INTO, on a read-only connection. The target
 * must not exist. Throws when better-sqlite3 cannot be loaded or the file is missing.
 */
export function vacuumEventsInto(file, target) {
  const { Database, reason } = loadEngine();
  if (!Database) throw new Error(`better-sqlite3 cannot be loaded (${reason}); run: npm rebuild better-sqlite3`);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.exec(`VACUUM INTO '${String(target).replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

/** Cleans text before it is stored: private blocks are removed, then credentials are masked. */
export function sanitizeText(text) {
  return mask(stripPrivate(String(text ?? '')));
}

/** Stores one captured tool event. */
export function appendEvent(db, event) {
  db.prepare(
    'INSERT INTO events (session, ts, tool, paths, command, exit_code, result_tail) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(event.session, event.ts, event.tool, event.paths, event.command, event.exit_code, event.result_tail);
}

/** Sessions with unprocessed events, oldest id first, without the excluded session. */
export function pendingSessions(db, exclude = '') {
  return db.prepare('SELECT session FROM events WHERE processed = 0 AND session != ? GROUP BY session ORDER BY MIN(id)')
    .all(exclude)
    .map((row) => row.session);
}

/** The oldest unprocessed events of a session. */
export function pendingEvents(db, session, limit = BATCH_EVENTS) {
  return db.prepare(
    'SELECT id, ts, tool, paths, command, exit_code, result_tail FROM events WHERE processed = 0 AND session = ? ORDER BY id LIMIT ?',
  ).all(session, limit);
}

/** Marks events as processed. */
export function markEventsProcessed(db, ids) {
  const update = db.prepare('UPDATE events SET processed = 1 WHERE id = ?');
  db.transaction((list) => {
    for (const id of list) update.run(id);
  })(ids);
}

/** Removes the processed events older than PROCESSED_RETENTION_MS. */
export function pruneProcessedEvents(db, now = Date.now()) {
  db.prepare('DELETE FROM events WHERE processed = 1 AND ts < ?').run(now - PROCESSED_RETENTION_MS);
}

/** Removes the unprocessed events of a session: the call limit of the session is reached, so they are never processed. */
export function dropPendingEvents(db, session) {
  db.prepare('DELETE FROM events WHERE processed = 0 AND session = ?').run(session);
}

/** Removes every event of a session (an off-record session). */
export function dropSessionEvents(db, session) {
  db.prepare('DELETE FROM events WHERE session = ?').run(session);
}

/** The sessions with any event in the queue, for the off-record check. */
export function eventSessions(db) {
  return db.prepare('SELECT DISTINCT session FROM events').all().map((row) => row.session);
}

function metaValue(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

function setMetaValue(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/** Observer calls made for a session. */
export function callsUsed(db, session) {
  return Number(metaValue(db, `calls:${session}`) ?? 0);
}

/** Counts one observer call for a session. */
export function addCall(db, session) {
  setMetaValue(db, `calls:${session}`, String(callsUsed(db, session) + 1));
}

/** Stores one observation and returns its id. Fields are cleaned first. */
export function insertObservation(db, session, ts, observation) {
  const info = db.prepare(
    'INSERT INTO observations (session, ts, type, title, narrative, files, concepts) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    session,
    ts,
    sanitizeText(observation.type),
    sanitizeText(observation.title),
    sanitizeText(observation.narrative ?? ''),
    sanitizeText(observation.files ?? ''),
    sanitizeText(observation.concepts ?? ''),
  );
  return Number(info.lastInsertRowid);
}

/** Stores one summary and returns its id. Fields are cleaned first. */
export function insertSummary(db, session, ts, summary) {
  const info = db.prepare(
    'INSERT INTO summaries (session, ts, investigated, learned, completed, notes) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(
    session,
    ts,
    sanitizeText(summary.investigated),
    sanitizeText(summary.learned),
    sanitizeText(summary.completed),
    sanitizeText(summary.notes),
  );
  return Number(info.lastInsertRowid);
}

/** Observations, newest first. */
export function observationRows(db, limit = 1000) {
  return db.prepare(
    'SELECT id, session, ts, type, title, narrative, files, concepts FROM observations ORDER BY ts DESC, id DESC LIMIT ?',
  ).all(limit);
}

// Rows that contain the path as a substring; the exact entries are picked from them. Bounds the work of one lookup.
const FILE_CANDIDATE_ROWS = 500;

/**
 * Observations whose `files` list has `file` as one entry (entries are split on commas and line breaks), newest first, at most
 * `limit`. `file` is compared as written, so the caller passes the realpath the observer stored.
 */
export function observationRowsForFile(db, file, limit = 15) {
  return db.prepare(
    'SELECT id, session, ts, type, title, files FROM observations WHERE instr(files, ?) > 0 ORDER BY ts DESC, id DESC LIMIT ?',
  ).all(file, FILE_CANDIDATE_ROWS)
    .filter((row) => row.files.split(/[,\n]/).some((entry) => entry.trim() === file))
    .slice(0, limit);
}

/** Summaries, newest first. */
export function summaryRows(db, limit = 1000) {
  return db.prepare(
    'SELECT id, session, ts, investigated, learned, completed, notes FROM summaries ORDER BY ts DESC, id DESC LIMIT ?',
  ).all(limit);
}
