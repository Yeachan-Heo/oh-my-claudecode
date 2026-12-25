/**
 * Shared full-text index for tool results and documents, on SQLite FTS5 through better-sqlite3. One file per index name:
 * `<state root>/state/fts/<name>.db`. A source keeps its whole text (for fetch) and is cut into chunks of about 1.5 KiB with
 * a two-line overlap. Every chunk is indexed twice, by a porter table and by a trigram table; search merges the two rankings
 * with reciprocal rank fusion (k = 60). `upsert` keeps a reference's rows (one row per entry, with a key and a position) in the
 * same tables, so a row is read back whole by key or by its neighbours.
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

import { assertNoNestedQuantifier } from './compress-rules-compile.mjs';

const require = createRequire(import.meta.url);

const SCHEMA_VERSION = 2;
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
const ROW_KIND_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const ROW_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_NEIGHBORS = 50;
const RESERVED_META_KEYS = new Set(['retention_days']);
// The columns of a row (a source of upsert) as the row readers return them.
const ROW_COLUMNS = 'sources.row_key AS key, sources.kind AS kind, sources.ref AS ref, sources.pos AS pos, sources.sha AS sha, '
  + 'sources.session AS session, sources.agent AS agent, sources.tool AS tool, sources.created AS created, sources.body AS text';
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
  body TEXT NOT NULL,
  ref TEXT,
  row_key TEXT,
  pos INTEGER
);
CREATE INDEX IF NOT EXISTS sources_sha ON sources (sha, created);
CREATE INDEX IF NOT EXISTS sources_created ON sources (created);
CREATE INDEX IF NOT EXISTS sources_row_key ON sources (row_key);
CREATE INDEX IF NOT EXISTS sources_ref ON sources (kind, ref, pos);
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

// The columns that schema 2 adds to sources. A file of schema 1 has none of them, and SCHEMA cannot index them until they exist.
const ROW_COLUMNS_V2 = [['ref', 'TEXT'], ['row_key', 'TEXT'], ['pos', 'INTEGER']];

function addRowColumns(db) {
  const existing = db.prepare('PRAGMA table_info(sources)').all().map((column) => column.name);
  if (existing.length === 0) return;
  for (const [name, type] of ROW_COLUMNS_V2) {
    if (!existing.includes(name)) db.exec(`ALTER TABLE sources ADD COLUMN ${name} ${type}`);
  }
}

function migrate(db) {
  if (db.pragma('user_version', { simple: true }) === SCHEMA_VERSION) return;
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    if (version > SCHEMA_VERSION) throw new Error(`FTS index schema ${version} is newer than this OMC (${SCHEMA_VERSION}).`);
    if (version === SCHEMA_VERSION) return;
    addRowColumns(db);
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
  checkSource({ sourceKey, kind, session, agent, tool, text });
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
    insertSource(db, { sourceKey, kind, session, agent, tool, sha, bytes, chunks, text });
    return { sha, added: true };
  }).immediate());
}

/**
 * Stores one source under `sourceKey` in place of the source already stored under that key. A new text removes the old chunks
 * and is indexed again; the same text keeps its chunks and takes the time of this call as `created`, so the retention counts
 * from this call. Returns `{ sha, added }`, where `added` is false when the text was already stored, or null when the index is
 * off. Throws a TypeError for a bad `kind`, `sourceKey` or `text`.
 */
export function replaceSource(store, { sourceKey, kind, session = null, agent = null, tool = null, text }) {
  checkSource({ sourceKey, kind, session, agent, tool, text });
  if (!store) return null;
  const sha = sha256(text).slice(0, 12);
  const bytes = Buffer.byteLength(text, 'utf8');
  const chunks = chunkText(text);
  return run(store, null, (db) => db.transaction(() => {
    const existing = db.prepare('SELECT id, sha FROM sources WHERE source_key = ?').get(sourceKey);
    if (existing && existing.sha === sha) {
      db.prepare('UPDATE sources SET created = ? WHERE id = ?').run(Date.now(), existing.id);
      return { sha, added: false };
    }
    if (existing) deleteSource(db, existing.id);
    insertSource(db, { sourceKey, kind, session, agent, tool, sha, bytes, chunks, text });
    return { sha, added: true };
  }).immediate());
}

// The checks of add and replaceSource: the arguments of one source, or a TypeError.
function checkSource({ sourceKey, kind, session, agent, tool, text }) {
  if (typeof sourceKey !== 'string' || sourceKey === '') throw new TypeError('add needs a sourceKey');
  if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) throw new TypeError('kind must start with tool:, run: or doc:');
  if (typeof text !== 'string') throw new TypeError('add needs text');
  for (const value of [session, agent, tool]) {
    if (value !== null && typeof value !== 'string') throw new TypeError('session, agent and tool must be strings or null');
  }
}

// Writes one source row and indexes its chunks in both tables.
function insertSource(db, { sourceKey, kind, session, agent, tool, sha, bytes, chunks, text }) {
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
}

// Removes one source with its chunks in both tables.
function deleteSource(db, id) {
  db.prepare('DELETE FROM chunks_porter WHERE CAST(source_id AS INTEGER) = ?').run(id);
  db.prepare('DELETE FROM chunks_trigram WHERE CAST(source_id AS INTEGER) = ?').run(id);
  db.prepare('DELETE FROM sources WHERE id = ?').run(id);
}

/**
 * Replaces the rows of one reference (a transcript file, a document) under `kind`. A row with a new key is stored and indexed;
 * a row whose text changed is re-indexed; a row whose key is no longer in `rows` is removed. A row is `{ key, pos, text,
 * created, session?, agent?, tool? }`: `key` is unique within the index (1 to 64 letters, digits, `_` or `-`), `pos` orders the
 * rows of a reference, `created` is the row time in milliseconds. Returns `{ added, removed }` (`added` counts new and
 * re-indexed rows), or null when the index is off. Throws a TypeError for a bad argument.
 */
export function upsert(store, kind, ref, rows) {
  if (typeof kind !== 'string' || !ROW_KIND_PATTERN.test(kind)) throw new TypeError(`kind must match ${ROW_KIND_PATTERN}: ${String(kind)}`);
  if (typeof ref !== 'string' || ref === '') throw new TypeError('upsert needs a ref');
  if (!Array.isArray(rows)) throw new TypeError('upsert needs an array of rows');
  const keys = new Set();
  const prepared = rows.map((row) => {
    if (!row || typeof row !== 'object') throw new TypeError('each row must be an object');
    const { key, pos, text, created } = row;
    if (typeof key !== 'string' || !ROW_KEY_PATTERN.test(key)) throw new TypeError(`row key must match ${ROW_KEY_PATTERN}`);
    if (keys.has(key)) throw new TypeError(`row key ${key} is given twice`);
    keys.add(key);
    if (!Number.isInteger(pos) || pos < 0) throw new TypeError('row pos must be a non-negative integer');
    if (typeof text !== 'string') throw new TypeError('row text must be a string');
    if (!Number.isInteger(created)) throw new TypeError('row created must be an integer timestamp in milliseconds');
    const session = row.session ?? null;
    const agent = row.agent ?? null;
    const tool = row.tool ?? null;
    for (const value of [session, agent, tool]) {
      if (value !== null && typeof value !== 'string') throw new TypeError('session, agent and tool must be strings or null');
    }
    return {
      key, pos, text, created, session, agent, tool,
      sourceKey: JSON.stringify([kind, ref, key]),
      sha: sha256(text).slice(0, 12),
      bytes: Buffer.byteLength(text, 'utf8'),
      chunks: chunkText(text),
    };
  });
  if (!store) return null;
  return run(store, null, (db) => db.transaction(() => {
    const find = db.prepare('SELECT id, sha, pos, created, session, agent, tool FROM sources WHERE source_key = ?');
    const insert = db.prepare(
      'INSERT INTO sources (source_key, kind, session, agent, tool, sha, bytes, created, body, ref, row_key, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const replace = db.prepare('UPDATE sources SET session = ?, agent = ?, tool = ?, sha = ?, bytes = ?, created = ?, body = ?, pos = ? WHERE id = ?');
    const touch = db.prepare('UPDATE sources SET session = ?, agent = ?, tool = ?, created = ?, pos = ? WHERE id = ?');
    const remove = db.prepare('DELETE FROM sources WHERE id = ?');
    const porter = db.prepare('INSERT INTO chunks_porter (text, source_id, ord) VALUES (?, ?, ?)');
    const trigram = db.prepare('INSERT INTO chunks_trigram (text, source_id, ord) VALUES (?, ?, ?)');
    const indexChunks = (id, chunks) => chunks.forEach((chunk, ord) => {
      porter.run(chunk, id, ord);
      trigram.run(chunk, id, ord);
    });
    const deletePorter = db.prepare('DELETE FROM chunks_porter WHERE CAST(source_id AS INTEGER) = ?');
    const deleteTrigram = db.prepare('DELETE FROM chunks_trigram WHERE CAST(source_id AS INTEGER) = ?');
    const unindex = (id) => {
      deletePorter.run(id);
      deleteTrigram.run(id);
    };
    let added = 0;
    for (const row of prepared) {
      const existing = find.get(row.sourceKey);
      if (!existing) {
        const info = insert.run(row.sourceKey, kind, row.session, row.agent, row.tool, row.sha, row.bytes, row.created, row.text, ref, row.key, row.pos);
        indexChunks(Number(info.lastInsertRowid), row.chunks);
        added += 1;
      } else if (existing.sha !== row.sha) {
        unindex(existing.id);
        replace.run(row.session, row.agent, row.tool, row.sha, row.bytes, row.created, row.text, row.pos, existing.id);
        indexChunks(existing.id, row.chunks);
        added += 1;
      } else if (existing.pos !== row.pos || existing.created !== row.created
        || existing.session !== row.session || existing.agent !== row.agent || existing.tool !== row.tool) {
        touch.run(row.session, row.agent, row.tool, row.created, row.pos, existing.id);
      }
    }
    let removed = 0;
    for (const stale of db.prepare('SELECT id, row_key FROM sources WHERE kind = ? AND ref = ?').all(kind, ref)) {
      if (keys.has(stale.row_key)) continue;
      unindex(stale.id);
      remove.run(stale.id);
      removed += 1;
    }
    return { added, removed };
  }).immediate());
}

/** The row with this key (the newest one when two references share it), or null for an unknown key, a null store or a damaged index. */
export function getRow(store, key) {
  if (typeof key !== 'string' || !ROW_KEY_PATTERN.test(key)) throw new TypeError(`row key must match ${ROW_KEY_PATTERN}`);
  if (!store) return null;
  return run(store, null, (db) => db.prepare(
    `SELECT ${ROW_COLUMNS} FROM sources WHERE sources.row_key = ? ORDER BY sources.created DESC LIMIT 1`,
  ).get(key) ?? null);
}

/**
 * The row with this key, with up to `before` rows before it and up to `after` rows after it, all of the same kind and reference,
 * in position order. Null for an unknown key, a null store or a damaged index. Counts are 0..50.
 */
export function neighbors(store, key, { before = 0, after = 0 } = {}) {
  if (typeof key !== 'string' || !ROW_KEY_PATTERN.test(key)) throw new TypeError(`row key must match ${ROW_KEY_PATTERN}`);
  for (const count of [before, after]) {
    if (!Number.isInteger(count) || count < 0 || count > MAX_NEIGHBORS) throw new TypeError(`neighbour counts must be 0..${MAX_NEIGHBORS}`);
  }
  if (!store) return null;
  return run(store, null, (db) => {
    const anchor = db.prepare('SELECT id, kind, ref, pos FROM sources WHERE row_key = ? ORDER BY created DESC LIMIT 1').get(key);
    if (!anchor) return null;
    const earlier = db.prepare(
      `SELECT ${ROW_COLUMNS} FROM sources WHERE sources.kind = ? AND sources.ref = ? AND sources.pos < ? ORDER BY sources.pos DESC LIMIT ?`,
    ).all(anchor.kind, anchor.ref, anchor.pos, before).reverse();
    const self = db.prepare(`SELECT ${ROW_COLUMNS} FROM sources WHERE sources.id = ?`).get(anchor.id);
    const later = db.prepare(
      `SELECT ${ROW_COLUMNS} FROM sources WHERE sources.kind = ? AND sources.ref = ? AND sources.pos > ? ORDER BY sources.pos ASC LIMIT ?`,
    ).all(anchor.kind, anchor.ref, anchor.pos, after);
    return [...earlier, self, ...later];
  });
}

/** The string stored under `key` by setMeta, or null. */
export function getMeta(store, key) {
  if (typeof key !== 'string' || key === '') throw new TypeError('getMeta needs a key');
  if (!store) return null;
  return run(store, null, (db) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null);
}

/** Stores a string under `key`, overwriting the old value. Throws a TypeError for a bad key or value, or for a key the index keeps. */
export function setMeta(store, key, value) {
  if (typeof key !== 'string' || key === '') throw new TypeError('setMeta needs a key');
  if (RESERVED_META_KEYS.has(key)) throw new TypeError(`${key} is kept by the index`);
  if (typeof value !== 'string') throw new TypeError('setMeta needs a string value');
  if (!store) return;
  run(store, undefined, (db) => db.transaction(() => {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }).immediate());
}

// Each query term becomes one quoted phrase; the terms are joined with OR and the ranking decides the order.
function ftsQuery(query) {
  const terms = query.split(/\s+/).filter(Boolean).slice(0, MAX_QUERY_TERMS);
  if (terms.length === 0) return null;
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ');
}

// The best chunk of each source, in rank order, up to CANDIDATES_PER_TABLE sources: a long source cannot fill the pool by itself.
function firstChunkPerSource(rows) {
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.sourceId)) continue;
    seen.add(row.sourceId);
    out.push(row);
    if (out.length === CANDIDATES_PER_TABLE) break;
  }
  return out;
}

/**
 * Chunks matching `query`, best first. `source` keeps one kind prefix (`'tool:'`, `'run:'`, `'doc:'`); `kind` keeps one exact
 * kind (the kind of an upsert); `since` keeps the sources created at or after that time (ms); `sort` is `'rank'` (fused rank)
 * or `'recent'` (newest source first, then rank). Each hit has `sha`, `kind`, `session`, `agent`, `tool`,
 * `created` (ms), `ord` (chunk index in its source) and `text`. `perSource` keeps one hit per source (its best chunk), so the
 * candidates and the limit count sources, not chunks.
 */
export function search(store, query, { limit = DEFAULT_SEARCH_LIMIT, source = null, kind = null, since = null, sort = 'rank', shas = null, perSource = false } = {}) {
  if (typeof query !== 'string') throw new TypeError('search needs a query string');
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new TypeError(`limit must be 1..${MAX_SEARCH_LIMIT}`);
  if (source !== null && !SOURCE_PREFIXES.has(source)) throw new TypeError('source must be tool:, run: or doc:');
  if (kind !== null && (typeof kind !== 'string' || kind === '')) throw new TypeError('kind must be a non-empty string or null');
  if (since !== null && !Number.isFinite(since)) throw new TypeError('since must be a timestamp in milliseconds or null');
  if (sort !== 'rank' && sort !== 'recent') throw new TypeError("sort must be 'rank' or 'recent'");
  if (typeof perSource !== 'boolean') throw new TypeError('perSource must be a boolean');
  if (shas !== null && (!Array.isArray(shas) || shas.some((sha) => typeof sha !== 'string' || !SHA_PATTERN.test(sha)))) {
    throw new TypeError('shas must be an array of 12-character sha prefixes or null');
  }
  const match = ftsQuery(query);
  if (!store || match === null || shas?.length === 0) return [];
  // The sha list is part of the SQL, so the candidates are the chunks of these sources only.
  const shaClause = shas === null ? '' : `AND sources.sha IN (${shas.map(() => '?').join(', ')})`;
  return run(store, [], (db) => {
    const merged = new Map();
    for (const table of ['chunks_porter', 'chunks_trigram']) {
      const statement = db.prepare(
        `SELECT sources.sha AS sha, sources.kind AS kind, sources.session AS session, sources.agent AS agent,
           sources.tool AS tool, sources.created AS created, sources.row_key AS key, ${table}.source_id AS sourceId, ${table}.ord AS ord, ${table}.text AS text
         FROM ${table} JOIN sources ON sources.id = CAST(${table}.source_id AS INTEGER)
         WHERE ${table} MATCH ? AND (? IS NULL OR substr(sources.kind, 1, length(?)) = ?)
           AND (? IS NULL OR sources.kind = ?) AND (? IS NULL OR sources.created >= ?)
           ${shaClause}
         ORDER BY bm25(${table})${perSource ? '' : ' LIMIT ?'}`,
      );
      const params = [match, source, source, source, kind, kind, since, since, ...(shas ?? [])];
      const rows = perSource ? firstChunkPerSource(statement.iterate(...params)) : statement.all(...params, CANDIDATES_PER_TABLE);
      rows.forEach((row, index) => {
        const key = perSource ? `${row.sourceId}` : `${row.sourceId}:${row.ord}`;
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
      key: row.key,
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
 * The newest sources of one session that the main agent stored (a subagent's sources are left out), newest first, at most `limit`.
 * A null `session` matches the sources stored without one. Each
 * has `sha`, `kind`, `tool`, `created` (ms) and `bytes` (UTF-8 size of the original). Returns [] when the index is off.
 */
export function listSources(store, { session = null, limit = DEFAULT_SEARCH_LIMIT } = {}) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) throw new TypeError(`limit must be 1..${MAX_SEARCH_LIMIT}`);
  if (!store) return [];
  return run(store, [], (db) => db.prepare(
    'SELECT sha, kind, tool, created, bytes FROM sources WHERE session IS ? AND agent IS NULL ORDER BY created DESC, id DESC LIMIT ?',
  ).all(session, limit));
}

/**
 * Whether the store holds a source of this kind for this session (a null `session` matches the sources stored without one).
 * False when the index is off.
 */
export function hasSource(store, { session = null, kind }) {
  if (!store) return false;
  return run(store, false, (db) => db.prepare(
    'SELECT 1 FROM sources WHERE session IS ? AND kind = ? LIMIT 1',
  ).get(session, kind) !== undefined);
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
  if (pattern !== null) assertNoNestedQuantifier(pattern);
  const regex = pattern === null ? null : new RegExp(pattern);
  if (!store) return null;
  return run(store, null, (db) => {
    const row = db.prepare('SELECT sha, kind, body FROM sources WHERE sha = ? ORDER BY created DESC LIMIT 1').get(sha);
    if (!row) return null;
    return regex === null ? fetchChars(row, offset, limit) : fetchLines(row, regex, offset, limit, contextLines);
  });
}

function checkKind(kind) {
  if (typeof kind !== 'string' || !KIND_PATTERN.test(kind)) throw new TypeError('kind must start with tool:, run: or doc:');
}

// A store_add document is one source per path, stored as `[<where>]` and a newline, then its text.

/** Total bytes of the documents of one kind (`doc:<label>`), the `[path]` line not counted; 0 when there are none. Null for a null store or a damaged index. */
export function kindBytes(store, kind) {
  checkKind(kind);
  if (!store) return null;
  return run(store, null, (db) => db.prepare(
    'SELECT COALESCE(SUM(bytes - length(CAST(substr(body, 1, instr(body, char(10))) AS BLOB))), 0) AS total FROM sources WHERE kind = ?',
  ).get(kind).total);
}

/**
 * The texts of the documents of one kind, oldest first, each without its `[path]` line; [] for none. Null for a null store or a
 * damaged index. A document without its `[path]` line is an error.
 */
export function kindTexts(store, kind) {
  checkKind(kind);
  if (!store) return null;
  return run(store, null, (db) => db.prepare('SELECT body FROM sources WHERE kind = ? ORDER BY created, id').all(kind).map(({ body }) => {
    const end = body.indexOf('\n');
    if (!body.startsWith('[') || end === -1) throw new Error(`a document of ${kind} has no [path] line`);
    return body.slice(end + 1);
  }));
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
