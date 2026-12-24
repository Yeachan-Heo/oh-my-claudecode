/**
 * Shared full-text index for tool results and documents, on SQLite FTS5 through better-sqlite3. One file per index name:
 * `<state root>/state/fts/<name>.db`. A source keeps its whole text (for fetch) and is cut into chunks of about 1.5 KiB with
 * a two-line overlap. Every chunk is indexed twice, by a porter table and by a trigram table; search merges the two rankings
 * with reciprocal rank fusion (k = 60).
 *
 * A damaged file (SQLITE_CORRUPT, SQLITE_NOTADB) is renamed to `<file>.corrupt-<ts>`, never deleted, and the index starts empty.
 * Without a loadable better-sqlite3 or without FTS5, openStore returns null and ftsStoreUnavailableReason() says why. Every
 * function accepts a null store and does nothing with it, so a caller can keep one code path.
 */

import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);

const SCHEMA_VERSION = 1;
const CHUNK_BYTES = 1536;
const CHUNK_OVERLAP_LINES = 2;
const RRF_K = 60;
const CANDIDATES_PER_TABLE = 50;
const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 50;
const MAX_QUERY_TERMS = 16;
const DEFAULT_FETCH_LIMIT = 3000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const FILE_PATTERN = /^[a-z][a-z0-9-]{0,63}\.db$/;
const KIND_PATTERN = /^(tool|run|doc):\S/;
const SHA_PATTERN = /^[0-9a-f]{12}$/;
const SOURCE_PREFIXES = new Set(['tool:', 'run:', 'doc:']);
const DAMAGE_CODE = /^SQLITE_(CORRUPT|NOTADB)/;
const BUSY_CODE = /^SQLITE_BUSY/;
const BUSY_TIMEOUT_MS = 5000;
const BUSY_RETRY_STEP_MS = 25;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY,
  source_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  session TEXT,
  agent TEXT,
  tool TEXT,
  sha TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  created INTEGER NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sources_sha ON sources (sha, created);
CREATE INDEX IF NOT EXISTS sources_created ON sources (created);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_porter USING fts5(text, source_id UNINDEXED, ord UNINDEXED, tokenize = 'porter unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(text, source_id UNINDEXED, ord UNINDEXED, tokenize = 'trigram');
`;

// The engine is loaded on first use. A missing native binding or a build without FTS5 leaves `reason` set and `Database` null.
let engine = null;

function loadEngine() {
  if (engine) return engine;
  engine = { Database: null, reason: null };
  try {
    const loaded = require('better-sqlite3');
    const Database = typeof loaded === 'function' ? loaded : loaded?.default;
    if (typeof Database !== 'function') throw new Error('better-sqlite3 did not export a Database constructor');
    const probe = new Database(':memory:');
    try {
      const options = probe.pragma('compile_options').map((row) => row.compile_options);
      if (options.includes('ENABLE_FTS5')) engine.Database = Database;
      else engine.reason = 'SQLite in better-sqlite3 is built without FTS5 (ENABLE_FTS5). Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.';
    } finally {
      probe.close();
    }
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim().slice(0, 240);
    engine.reason = `better-sqlite3 native binding is unavailable (${detail}). Run \`npm rebuild better-sqlite3\` in the OMC plugin directory, then restart Claude Code.`;
  }
  return engine;
}

/** Why the index is off (a text for the user), or null when openStore works. */
export function ftsStoreUnavailableReason() {
  return loadEngine().reason;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const isDamage = (error) => DAMAGE_CODE.test(String(error?.code ?? ''));
const isBusy = (error) => BUSY_CODE.test(String(error?.code ?? ''));
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function closeQuietly(db) {
  try {
    db.close();
  } catch {
    // the handle is already closed
  }
}

// Moves the file and its WAL and shared-memory companions aside. Names are unique, so an earlier copy is never overwritten.
function quarantine(file) {
  const ts = Date.now();
  let serial = 0;
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    if (!existsSync(path)) continue;
    let target = `${path}.corrupt-${ts}`;
    while (existsSync(target)) target = `${path}.corrupt-${ts}-${++serial}`;
    renameSync(path, target);
  }
}

function migrate(db) {
  if (db.pragma('user_version', { simple: true }) === SCHEMA_VERSION) return;
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (version > SCHEMA_VERSION) throw new Error(`FTS index schema ${version} is newer than this OMC (${SCHEMA_VERSION}).`);
    if (version === SCHEMA_VERSION) return;
    db.exec(SCHEMA);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

function writeRetention(db, retentionDays) {
  const value = retentionDays === null ? 'null' : String(retentionDays);
  db.transaction(() => {
    db.prepare("INSERT INTO meta (key, value) VALUES ('retention_days', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(value);
  }).immediate();
}

function readRetention(db) {
  const value = db.prepare("SELECT value FROM meta WHERE key = 'retention_days'").get()?.value;
  return value === undefined || value === 'null' ? null : Number(value);
}

// Switches the file to WAL unless it is in WAL already. Switching from a rollback journal upgrades a read lock to a write lock,
// and SQLite returns SQLITE_BUSY at once for that upgrade without calling the busy handler (sqlite3.c, btreeInvokeBusyHandler
// runs only with no open transaction). So this one step is retried until BUSY_TIMEOUT_MS of wall-clock time has passed since
// the call began. One deadline covers the whole call: each attempt's busy_timeout is capped to the time left, and no new attempt
// starts after the deadline. The busy_timeout is restored to BUSY_TIMEOUT_MS afterwards for the later statements.
function enableWal(db) {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    db.pragma(`busy_timeout = ${deadline - Date.now()}`);
    try {
      if (db.pragma('journal_mode', { simple: true }) !== 'wal') db.pragma('journal_mode = WAL');
      break;
    } catch (error) {
      if (!isBusy(error) || Date.now() >= deadline) throw error;
      sleepSync(BUSY_RETRY_STEP_MS);
      if (Date.now() >= deadline) throw error;
    }
  }
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

// Opens one file with the WAL journal and a busy timeout. `retentionDays` is written only when given.
function openDatabase(Database, file, retentionDays) {
  const db = new Database(file);
  try {
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
    enableWal(db);
    migrate(db);
    if (retentionDays !== undefined) writeRetention(db, retentionDays);
    return db;
  } catch (error) {
    closeQuietly(db);
    throw error;
  }
}

// Opens a file; a damaged file is quarantined once and a fresh one is created in its place.
function openFile(Database, file, retentionDays) {
  try {
    return openDatabase(Database, file, retentionDays);
  } catch (error) {
    if (!isDamage(error)) throw error;
    quarantine(file);
    return openDatabase(Database, file, retentionDays);
  }
}

// Runs one action on the store's connection. A damaged index is quarantined, reopened empty, and `fallback` is returned.
function run(store, fallback, action) {
  try {
    return action(store.db);
  } catch (error) {
    if (!isDamage(error)) throw error;
    closeQuietly(store.db);
    quarantine(store.file);
    store.db = openFile(store.Database, store.file, store.retentionDays);
    return fallback;
  }
}

/**
 * Opens (creating when missing) the index `name` under `<stateRoot>/state/fts`. `retentionDays` is a positive integer or
 * null (no expiry); when given, it is stored in the file, so the session-start purge (pruneFtsStores) uses it. When omitted,
 * the stored value is kept. Returns null when the index is unavailable; a schema newer than this code throws.
 */
export function openStore(name, { stateRoot, retentionDays } = {}) {
  if (typeof name !== 'string' || !NAME_PATTERN.test(name)) throw new TypeError(`index name must match ${NAME_PATTERN}: ${String(name)}`);
  if (typeof stateRoot !== 'string' || stateRoot === '') throw new TypeError('openStore needs the state root');
  if (retentionDays !== undefined && retentionDays !== null && !(Number.isInteger(retentionDays) && retentionDays > 0)) {
    throw new TypeError('retentionDays must be a positive integer or null');
  }
  const { Database } = loadEngine();
  if (!Database) return null;
  const dir = join(stateRoot, 'state', 'fts');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}.db`);
  return { name, file, Database, retentionDays, db: openFile(Database, file, retentionDays) };
}

/** Closes the store's connection. The store must not be used afterwards. */
export function closeStore(store) {
  if (store) store.db.close();
}

// Cuts a line longer than CHUNK_BYTES into pieces of at most CHUNK_BYTES bytes, never inside a code point.
function splitLongLine(line) {
  const pieces = [];
  let piece = '';
  let bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char, 'utf8');
    if (piece !== '' && bytes + size > CHUNK_BYTES) {
      pieces.push(piece);
      piece = '';
      bytes = 0;
    }
    piece += char;
    bytes += size;
  }
  pieces.push(piece);
  return pieces;
}

/** Splits text into chunks of about CHUNK_BYTES, whole lines (a longer line is cut), each following chunk starting CHUNK_OVERLAP_LINES lines back. */
function chunkText(text) {
  const lines = text
    .split('\n')
    .flatMap((line) => (Buffer.byteLength(line, 'utf8') > CHUNK_BYTES ? splitLongLine(line) : [line]));
  const chunks = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let bytes = 0;
    while (end < lines.length) {
      const size = Buffer.byteLength(lines[end], 'utf8') + 1;
      if (end > start && bytes + size > CHUNK_BYTES) break;
      bytes += size;
      end += 1;
    }
    chunks.push(lines.slice(start, end).join('\n'));
    if (end === lines.length) break;
    start = Math.max(end - CHUNK_OVERLAP_LINES, start + 1);
  }
  return chunks;
}

/**
 * Stores one source keyed by `sourceKey` and indexes its chunks. `kind` starts with `tool:`, `run:` or `doc:`. Returns
 * `{ sha, added }`, where `sha` is the 12-character prefix of the text's sha256, or null when the index is off. A repeated
 * `sourceKey` keeps the stored text, sha and chunks (`added` is false) and moves the source's `created` to now, never back,
 * so the source counts as fresh for the `recent` sort and for retention.
 */
export function add(store, { sourceKey, kind, session = null, agent = null, tool = null, text }) {
  if (typeof sourceKey !== 'string' || sourceKey === '') throw new TypeError('add needs a sourceKey');
  if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) throw new TypeError('kind must start with tool:, run: or doc:');
  if (typeof text !== 'string') throw new TypeError('add needs text');
  for (const value of [session, agent, tool]) {
    if (value !== null && typeof value !== 'string') throw new TypeError('session, agent and tool must be strings or null');
  }
  if (!store) return null;
  const sha = sha256(text).slice(0, 12);
  const bytes = Buffer.byteLength(text, 'utf8');
  const chunks = chunkText(text);
  return run(store, null, (db) => db.transaction(() => {
    const existing = db.prepare('SELECT id, sha FROM sources WHERE source_key = ?').get(sourceKey);
    if (existing) {
      db.prepare('UPDATE sources SET created = MAX(created, ?) WHERE id = ?').run(Date.now(), existing.id);
      return { sha: existing.sha, added: false };
    }
    const info = db.prepare(
      'INSERT INTO sources (source_key, kind, session, agent, tool, sha, bytes, created, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(sourceKey, kind, session, agent, tool, sha, bytes, Date.now(), text);
    const id = Number(info.lastInsertRowid);
    const porter = db.prepare('INSERT INTO chunks_porter (text, source_id, ord) VALUES (?, ?, ?)');
    const trigram = db.prepare('INSERT INTO chunks_trigram (text, source_id, ord) VALUES (?, ?, ?)');
    chunks.forEach((chunk, ord) => {
      porter.run(chunk, id, ord);
      trigram.run(chunk, id, ord);
    });
    return { sha, added: true };
  }).immediate());
}

// Each query term becomes one quoted phrase; the terms are joined with OR and the ranking decides the order.
function ftsQuery(query) {
  const terms = query.split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TERMS);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ');
}

/**
 * Chunks matching `query`, best first. `source` keeps one kind prefix (`'tool:'`, `'run:'`, `'doc:'`); `sort` is `'rank'`
 * (fused rank) or `'recent'` (newest source first, then rank). Each hit has `sha`, `kind`, `session`, `agent`, `tool`,
 * `created` (ms), `ord` (chunk index in its source) and `text`.
 */
export function search(store, query, { limit = DEFAULT_SEARCH_LIMIT, source = null, sort = 'rank' } = {}) {
  if (typeof query !== 'string') throw new TypeError('search needs a query string');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new TypeError(`limit must be 1..${MAX_SEARCH_LIMIT}`);
  if (source !== null && !SOURCE_PREFIXES.has(source)) throw new TypeError('source must be tool:, run: or doc:');
  if (sort !== 'rank' && sort !== 'recent') throw new TypeError("sort must be 'rank' or 'recent'");
  const match = ftsQuery(query);
  if (!store || match === null) return [];
  return run(store, [], (db) => {
    const merged = new Map();
    for (const table of ['chunks_porter', 'chunks_trigram']) {
      const rows = db.prepare(
        `SELECT sources.sha AS sha, sources.kind AS kind, sources.session AS session, sources.agent AS agent,
           sources.tool AS tool, sources.created AS created, ${table}.source_id AS sourceId, ${table}.ord AS ord, ${table}.text AS text
         FROM ${table} JOIN sources ON sources.id = CAST(${table}.source_id AS INTEGER)
         WHERE ${table} MATCH ? AND (? IS NULL OR substr(sources.kind, 1, length(?)) = ?)
         ORDER BY bm25(${table}) LIMIT ?`,
      ).all(match, source, source, source, CANDIDATES_PER_TABLE);
      rows.forEach((row, index) => {
        const key = `${row.sourceId}:${row.ord}`;
        const entry = merged.get(key) ?? { row, score: 0 };
        entry.score += 1 / (RRF_K + index + 1);
        merged.set(key, entry);
      });
    }
    const ranked = [...merged.values()];
    ranked.sort(sort === 'recent'
      ? (a, b) => b.row.created - a.row.created || b.score - a.score
      : (a, b) => b.score - a.score);
    return ranked.slice(0, limit).map(({ row }) => ({
      sha: row.sha,
      kind: row.kind,
      session: row.session,
      agent: row.agent,
      tool: row.tool,
      created: row.created,
      ord: row.ord,
      text: row.text,
    }));
  });
}

// A character slice. The end is moved past a high surrogate so that no pair is split.
function fetchChars(row, offset, limit) {
  const body = row.body;
  let end = Math.min(body.length, offset + limit);
  const last = body.charCodeAt(end - 1);
  if (end < body.length && last >= 0xd800 && last <= 0xdbff) end += 1;
  return {
    sha: row.sha,
    kind: row.kind,
    text: body.slice(offset, end),
    offset,
    next_offset: end < body.length ? end : null,
    total_lines: body.split('\n').length,
  };
}

// The lines matching `regex` with `contextLines` around them, numbered from 1, from line index `startLine` (0-based) on.
// Runs of non-adjacent lines are separated by `--`. A line that would exceed `limit` ends the output; next_offset is its index.
function fetchLines(row, regex, startLine, limit, contextLines) {
  const lines = row.body.split('\n');
  const selected = new Set();
  lines.forEach((line, index) => {
    if (!regex.test(line)) return;
    const last = Math.min(lines.length - 1, index + contextLines);
    for (let i = Math.max(0, index - contextLines); i <= last; i += 1) selected.add(i);
  });
  const indexes = [...selected].sort((a, b) => a - b).filter((index) => index >= startLine);
  const out = [];
  let size = 0;
  let nextOffset = null;
  for (let k = 0; k < indexes.length; k += 1) {
    const index = indexes[k];
    const separator = k > 0 && index !== indexes[k - 1] + 1 ? '--\n' : '';
    const piece = `${separator}${index + 1}: ${lines[index]}`;
    if (size + piece.length + 1 > limit) {
      if (size > 0) {
        nextOffset = index;
        break;
      }
      out.push(piece.slice(0, limit));
      nextOffset = index + 1 < lines.length ? index + 1 : null;
      break;
    }
    out.push(piece);
    size += piece.length + 1;
  }
  return {
    sha: row.sha,
    kind: row.kind,
    text: out.join('\n'),
    offset: startLine,
    next_offset: nextOffset,
    total_lines: lines.length,
  };
}

/**
 * Reads a stored source by its sha prefix (the newest one when two share it). Without `pattern`, `offset` and `limit` are a
 * character slice (UTF-16 code units) and `next_offset` is the offset of the rest. With `pattern` (a JavaScript regular
 * expression, invalid ones throw), the matching lines are returned with their 1-based numbers and `context_lines` around
 * them, from line index `offset` (0-based) on, and `limit` bounds the characters. Returns null for an unknown sha.
 */
export function fetch(store, sha, { offset = 0, limit = DEFAULT_FETCH_LIMIT, pattern = null, context_lines: contextLines = 0 } = {}) {
  if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) throw new TypeError('sha must be the 12-character lowercase hex prefix');
  if (!Number.isInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative integer');
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('limit must be a positive integer');
  if (!Number.isInteger(contextLines) || contextLines < 0) throw new TypeError('context_lines must be a non-negative integer');
  if (pattern !== null && typeof pattern !== 'string') throw new TypeError('pattern must be a string or null');
  const regex = pattern === null ? null : new RegExp(pattern);
  if (!store) return null;
  return run(store, null, (db) => {
    const row = db.prepare('SELECT sha, kind, body FROM sources WHERE sha = ? ORDER BY created DESC LIMIT 1').get(sha);
    if (!row) return null;
    return regex === null ? fetchChars(row, offset, limit) : fetchLines(row, regex, offset, limit, contextLines);
  });
}

// Deletes the sources older than the index's retention (none for a null retention). Returns the number of sources removed.
function purgeFile(Database, file, now) {
  const db = openFile(Database, file);
  try {
    const retentionDays = readRetention(db);
    if (retentionDays === null) return 0;
    const cutoff = now - retentionDays * DAY_MS;
    return db.transaction(() => {
      db.prepare('DELETE FROM chunks_porter WHERE CAST(source_id AS INTEGER) IN (SELECT id FROM sources WHERE created < ?)').run(cutoff);
      db.prepare('DELETE FROM chunks_trigram WHERE CAST(source_id AS INTEGER) IN (SELECT id FROM sources WHERE created < ?)').run(cutoff);
      return db.prepare('DELETE FROM sources WHERE created < ?').run(cutoff).changes;
    }).immediate();
  } finally {
    closeQuietly(db);
  }
}

/**
 * Applies the retention of every index file under `<stateRoot>/state/fts` (session start). A file that cannot be purged is
 * quarantined like a damaged one. Returns the number of sources removed; 0 when the index is off or has no files.
 */
export function pruneFtsStores(stateRoot, now = Date.now()) {
  const { Database } = loadEngine();
  const dir = join(stateRoot, 'state', 'fts');
  if (!Database || !existsSync(dir)) return 0;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!FILE_PATTERN.test(name)) continue;
    const file = join(dir, name);
    try {
      removed += purgeFile(Database, file, now);
    } catch (error) {
      if (!isDamage(error)) throw error;
      quarantine(file);
    }
  }
  return removed;
}
