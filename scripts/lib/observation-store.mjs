/**
 * Observation queue and observation store of one project: `<omcRoot>/state/observations/events.db` on better-sqlite3 (an
 * optional dependency, loaded on first use like the FTS index). Capture writes the raw tool events into `events`; the observer
 * turns batches of them into `observations` and `summaries`, and the FTS index (fts-store.mjs) is built from these tables. The autonomous
 * memory adds one extract per session to `summaries` (origin 'extract', see upsertExtract); the two kinds are told apart by `origin`.
 * Text that is stored is cleaned first: private blocks are removed and credentials are masked (sanitizeText). The masking keeps commit
 * SHAs and long names readable, so it uses the credential patterns only: maskSpecific, then maskHighConfidenceSecrets (jev-mask.mjs),
 * which has no long-string rule.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { maskHighConfidenceSecrets } from './jev-mask.mjs';
import { stripPrivate } from './private-tags.mjs';
import { providerLib } from './provider-lib.mjs';

const require = createRequire(import.meta.url);
let maskText = null;

// The redaction library is loaded on first use, not at import: a plugin bundle runs alone with no scripts/provider/lib
// beside it, and loading it anyway would fail every start of the bundle. Storing text still fails closed without it.
function redact(text) {
  if (maskText === null) {
    const redactor = providerLib('redact.cjs');
    if (typeof redactor?.maskSpecific !== 'function') throw new Error('redaction library unavailable: scripts/provider/lib/redact.cjs has no maskSpecific');
    maskText = redactor.maskSpecific;
  }
  return maskText(text);
}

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
  notes TEXT NOT NULL,
  checkout TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'observer'
);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

// The columns summaries gained after the first schema. An older file gets them with their defaults, so its rows keep their values.
const SUMMARY_COLUMNS = [
  ['checkout', "TEXT NOT NULL DEFAULT ''"],
  ['origin', "TEXT NOT NULL DEFAULT 'observer'"],
];
const EXTRACT_INDEX = 'summaries_extract_session';

let engine = null;

function loadEngine() {
  if (engine) return engine;
  try {
    const Database = require('better-sqlite3');
    // require() loads the module without its native binding; the binding loads with the first database, so a probe opens one.
    new Database(':memory:').close();
    engine = { Database, reason: null };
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

// Adds the summary columns and the one-extract-per-session index to a file that lacks them. The check runs again inside an immediate
// transaction, so of two processes that open an old file at once the second one finds the columns already there.
function migrateSummaries(db) {
  const missing = () => {
    const have = new Set(db.prepare('PRAGMA table_info(summaries)').all().map((column) => column.name));
    const indexed = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(EXTRACT_INDEX) !== undefined;
    return SUMMARY_COLUMNS.some(([name]) => !have.has(name)) || !indexed;
  };
  if (!missing()) return;
  db.transaction(() => {
    if (!missing()) return;
    const have = new Set(db.prepare('PRAGMA table_info(summaries)').all().map((column) => column.name));
    for (const [name, definition] of SUMMARY_COLUMNS) {
      if (!have.has(name)) db.exec(`ALTER TABLE summaries ADD COLUMN ${name} ${definition}`);
    }
    // The unique key covers the extracts only: the observer stores one summary per batch, and those rows stay as they are.
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${EXTRACT_INDEX} ON summaries (session) WHERE origin = 'extract'`);
  }).immediate();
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
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('busy_timeout = 2000');
    db.exec(SCHEMA);
    migrateSummaries(db);
  } catch (error) {
    db.close();
    throw error;
  }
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
  return maskHighConfidenceSecrets(redact(stripPrivate(String(text ?? ''))));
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

/** Removes the unprocessed events of a session older than PROCESSED_RETENTION_MS and returns their number. The newer ones stay queued. */
export function dropExpiredPendingEvents(db, session, now = Date.now()) {
  return db.prepare('DELETE FROM events WHERE processed = 0 AND session = ? AND ts < ?')
    .run(session, now - PROCESSED_RETENTION_MS).changes;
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

/** Failed observer calls of a session since its last answered call. */
export function failuresUsed(db, session) {
  return Number(metaValue(db, `failures:${session}`) ?? 0);
}

/** The time (ms) before which the observer makes no new call for a session after a failed one, or 0. */
export function failureRetryAt(db, session) {
  return Number(metaValue(db, `retry:${session}`) ?? 0);
}

/** Counts one failed observer call for a session and sets the time before which it makes no new call. */
export function addFailure(db, session, retryAt) {
  setMetaValue(db, `failures:${session}`, String(failuresUsed(db, session) + 1));
  setMetaValue(db, `retry:${session}`, String(retryAt));
}

/** Clears the failed calls of a session: after an answered call, or when its events are dropped. */
export function clearFailures(db, session) {
  db.prepare('DELETE FROM meta WHERE key IN (?, ?)').run(`failures:${session}`, `retry:${session}`);
}

/** Records that a session has ended (the SessionEnd hook). The observer then processes its partial batch. */
export function markSessionEnded(db, session) {
  setMetaValue(db, `ended:${session}`, '1');
}

/** Whether the SessionEnd hook recorded the end of a session. */
export function isSessionEnded(db, session) {
  return metaValue(db, `ended:${session}`) !== null;
}

/** Removes the end of a session: a resumed session is live again, so the observer does not close it early. */
export function unmarkSessionEnded(db, session) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(`ended:${session}`);
}

/** Unprocessed events of a session. */
export function pendingCount(db, session) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM events WHERE processed = 0 AND session = ?').get(session).n);
}

/** Time of the newest event of a session, processed or not, or 0. */
export function lastEventTime(db, session) {
  return Number(db.prepare('SELECT MAX(ts) AS ts FROM events WHERE session = ?').get(session).ts ?? 0);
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

/** Stores one observer summary and returns its id. Fields are cleaned first. `checkout` is the working directory of the session. */
export function insertSummary(db, session, ts, summary, checkout = '') {
  const info = db.prepare(
    'INSERT INTO summaries (session, ts, investigated, learned, completed, notes, checkout) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    session,
    ts,
    sanitizeText(summary.investigated),
    sanitizeText(summary.learned),
    sanitizeText(summary.completed),
    sanitizeText(summary.notes),
    String(checkout),
  );
  return Number(info.lastInsertRowid);
}

/**
 * Stores the extract of one session (the text of its raw file), or refreshes the row of that session: one extract per session, keyed by
 * the session id. The text is cleaned first. Storing the same values again changes nothing. Returns true when a row was written or changed.
 */
export function upsertExtract(db, session, ts, checkout, text) {
  const info = db.prepare(
    `INSERT INTO summaries (session, ts, investigated, learned, completed, notes, checkout, origin)
     VALUES (?, ?, '', '', '', ?, ?, 'extract')
     ON CONFLICT (session) WHERE origin = 'extract'
     DO UPDATE SET ts = excluded.ts, notes = excluded.notes, checkout = excluded.checkout
     WHERE summaries.ts IS NOT excluded.ts OR summaries.notes IS NOT excluded.notes OR summaries.checkout IS NOT excluded.checkout`,
  ).run(session, ts, sanitizeText(text), String(checkout));
  return info.changes > 0;
}

const OBSERVATION_ROWS_SQL = 'SELECT id, session, ts, type, title, narrative, files, concepts FROM observations ORDER BY ts DESC, id DESC';

/** Observations, newest first. */
export function observationRows(db, limit = 1000) {
  return db.prepare(`${OBSERVATION_ROWS_SQL} LIMIT ?`).all(limit);
}

/**
 * Observations, newest first, at most `limit`, without the rows of the sessions that `isOff` names. `isOff` is asked once per
 * session. The rows are read one at a time and the read stops once `limit` rows are kept, so the store is not read whole.
 */
export function observationRowsOnRecord(db, limit, isOff) {
  const kept = [];
  if (limit <= 0) return kept;
  const offBySession = new Map();
  for (const row of db.prepare(OBSERVATION_ROWS_SQL).iterate()) {
    if (!offBySession.has(row.session)) offBySession.set(row.session, isOff(row.session));
    if (offBySession.get(row.session)) continue;
    kept.push(row);
    if (kept.length === limit) break;
  }
  return kept;
}

// Rows per spelling that contain the path as a substring, newest first; the exact entries are picked from them.
// Bounds the work of one lookup.
const FILE_CANDIDATE_ROWS = 500;

/**
 * Observations whose `files` list has one of `files` as one entry (entries are split on commas and line breaks), newest first, at
 * most `limit`, without the rows of the sessions that `isOff` names. The observer stores `files` as the model wrote it, so the caller
 * passes every spelling of the file to look for. `limit` counts the kept rows only: off-record rows never use up the limit.
 */
export function observationRowsForFile(db, files, limit, isOff) {
  const select = db.prepare(
    'SELECT id, session, ts, type, title, files FROM observations WHERE instr(files, ?) > 0 ORDER BY ts DESC, id DESC LIMIT ?',
  );
  const rows = new Map();
  const offBySession = new Map();
  for (const file of files) {
    let kept = 0;
    for (const row of select.iterate(file, FILE_CANDIDATE_ROWS)) {
      if (kept === limit) break;
      if (!row.files.split(/[,\n]/).some((entry) => entry.trim() === file)) continue;
      if (!offBySession.has(row.session)) offBySession.set(row.session, isOff(row.session));
      if (offBySession.get(row.session)) continue;
      rows.set(row.id, row);
      kept++;
    }
  }
  return [...rows.values()].sort((a, b) => b.ts - a.ts || b.id - a.id).slice(0, limit);
}

/**
 * Observer summaries, newest first. The extracts of the autonomous memory (origin 'extract') are left out: export, sync and the mem index
 * read only these rows, and an extract does not leave the machine or enter the index without its own consent.
 */
export function summaryRows(db, limit = 1000) {
  return db.prepare(
    "SELECT id, session, ts, investigated, learned, completed, notes FROM summaries WHERE origin = 'observer' ORDER BY ts DESC, id DESC LIMIT ?",
  ).all(limit);
}
