/**
 * The SQLite store of the code index, at <omcRoot>/state/code-index/index.sqlite. Definitions and text windows are rows of
 * `chunks`, searched through the FTS5 table `chunks_fts`; references and Markdown backtick names have their own tables.
 * The SQLite engine (better-sqlite3, or node:sqlite as the fallback) is loaded when the store opens, so a missing native
 * binding fails the code tools only.
 */

import type { Database } from 'better-sqlite3';
import { createHash } from 'crypto';
import { mkdirSync, realpathSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { loadSqliteEngine } from '../../../scripts/lib/sqlite-engine.mjs';
import { getOmcRoot } from '../worktree-paths.js';
import { PARSER_VERSION, type ParsedFile } from './parse.js';

/** Bump when the schema changes. */
const SCHEMA_VERSION = 1;
/**
 * The version of the index file: its schema and the parser that wrote its rows. An index of another version is emptied and
 * built again.
 */
const INDEX_VERSION = SCHEMA_VERSION * 1000 + PARSER_VERSION;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL
);
-- A file whose parse child died. It has no rows but this one until its content changes.
CREATE TABLE IF NOT EXISTS skipped_files (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  name TEXT,
  signature TEXT,
  parent TEXT,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_by_path ON chunks(path);
CREATE INDEX IF NOT EXISTS chunks_by_name ON chunks(name);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(body, content='chunks', content_rowid='id');
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, body) VALUES ('delete', old.id, old.body);
END;
CREATE TABLE IF NOT EXISTS refs (
  id INTEGER PRIMARY KEY,
  file_id INTEGER NOT NULL,
  line INTEGER NOT NULL,
  name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS refs_by_name ON refs(name);
CREATE INDEX IF NOT EXISTS refs_by_file ON refs(file_id);
CREATE TABLE IF NOT EXISTS doc_refs (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  line INTEGER NOT NULL,
  name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS doc_refs_by_name ON doc_refs(name);
CREATE INDEX IF NOT EXISTS doc_refs_by_path ON doc_refs(path);
`;

/**
 * The index file of a project: <omcRoot>/state/code-index/index.sqlite. Same rule as semanticIndexDbPath: a root whose state
 * directory is its own <root>/.omc keeps index.sqlite directly; any other root sharing a state directory (a workspace
 * marker, a submodule, a centralized state dir) keeps its file in a subdirectory named by a hash of its real path, so a
 * refresh of one root never removes the rows of another.
 */
export function codeIndexDbPath(root: string): string {
  const omcRoot = getOmcRoot(root);
  const directory = join(omcRoot, 'state', 'code-index');
  const realRoot = canonicalPath(root);
  if (canonicalPath(omcRoot) === join(realRoot, '.omc')) return join(directory, 'index.sqlite');
  return join(directory, createHash('sha256').update(realRoot).digest('hex').slice(0, 16), 'index.sqlite');
}

/** The path with its symbolic links resolved; a last part that does not exist yet is resolved through its parent. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

/** Opens the index of a project, creating the file and the schema. The caller closes it. */
export function openCodeIndex(root: string): Database {
  const dbPath = codeIndexDbPath(root);
  mkdirSync(dirname(dbPath), { recursive: true });
  const { Database: DatabaseConstructor, reason } = loadSqliteEngine();
  if (!DatabaseConstructor) throw new Error(reason ?? 'no SQLite engine with FTS5 is available');
  const db = new DatabaseConstructor(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const version = () => db.pragma('user_version', { simple: true });
  if (version() !== INDEX_VERSION) {
    const reset = db.transaction(() => {
      if (version() === INDEX_VERSION) return false;
      db.exec(
        'DROP TABLE IF EXISTS chunks_fts; DROP TABLE IF EXISTS chunks; DROP TABLE IF EXISTS refs; DROP TABLE IF EXISTS doc_refs; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS skipped_files;',
      );
      db.exec(SCHEMA);
      db.exec(`PRAGMA user_version = ${INDEX_VERSION}`);
      return true;
    });
    if (reset.immediate()) {
      try {
        db.exec('VACUUM');
      } catch {
        // The free pages are reused.
      }
    }
  }
  return db;
}

export interface FileState {
  mtimeMs: number;
  size: number;
  sha256: string;
}

export function fileStates(db: Database): Map<string, FileState> {
  return statesOf(db, 'files');
}

/** The files whose parse child died, with the state they had when they were skipped. */
export function skippedFileStates(db: Database): Map<string, FileState> {
  return statesOf(db, 'skipped_files');
}

function statesOf(db: Database, table: 'files' | 'skipped_files'): Map<string, FileState> {
  const rows = db.prepare(`SELECT path, sha256, mtime_ms AS mtimeMs, size FROM ${table}`).all() as Array<
    FileState & { path: string }
  >;
  return new Map(rows.map((row) => [row.path, { mtimeMs: row.mtimeMs, size: row.size, sha256: row.sha256 }]));
}

const DELETE_CHUNKS = 'DELETE FROM chunks WHERE path = ?';
const DELETE_REFS = 'DELETE FROM refs WHERE file_id = (SELECT id FROM files WHERE path = ?)';
const DELETE_DOC_REFS = 'DELETE FROM doc_refs WHERE path = ?';
const DELETE_FILE = 'DELETE FROM files WHERE path = ?';
const DELETE_SKIPPED = 'DELETE FROM skipped_files WHERE path = ?';

/**
 * Stores parsed files. A file whose sha256 did not change only gets its stat; a changed file replaces its rows.
 * Each batch is one transaction, so a failed batch leaves the previous rows in place.
 */
export function applyParsed(db: Database, files: ParsedFile[]): void {
  const states = fileStates(db);
  const upsertFile = db.prepare(
    'INSERT INTO files (path, sha256, mtime_ms, size) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256, mtime_ms = excluded.mtime_ms, size = excluded.size',
  );
  const deleteSkipped = db.prepare(DELETE_SKIPPED);
  const touchFile = db.prepare('UPDATE files SET mtime_ms = ?, size = ? WHERE path = ?');
  const insertChunk = db.prepare(
    'INSERT INTO chunks (path, kind, start_line, end_line, name, signature, parent, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const fileId = db.prepare('SELECT id FROM files WHERE path = ?');
  const insertRef = db.prepare('INSERT INTO refs (file_id, line, name) VALUES (?, ?, ?)');
  const insertDocRef = db.prepare('INSERT INTO doc_refs (path, line, name) VALUES (?, ?, ?)');
  const deleteChunks = db.prepare(DELETE_CHUNKS);
  const deleteRefs = db.prepare(DELETE_REFS);
  const deleteDocRefs = db.prepare(DELETE_DOC_REFS);

  const apply = db.transaction((batch: ParsedFile[]) => {
    for (const file of batch) {
      const previous = states.get(file.path);
      if (previous !== undefined && previous.sha256 === file.sha256) {
        touchFile.run(file.mtimeMs, file.size, file.path);
        continue;
      }
      deleteChunks.run(file.path);
      deleteRefs.run(file.path);
      deleteDocRefs.run(file.path);
      deleteSkipped.run(file.path);
      upsertFile.run(file.path, file.sha256, file.mtimeMs, file.size);
      const { id } = fileId.get(file.path) as { id: number };
      for (const def of file.defs) {
        insertChunk.run(
          file.path,
          'def',
          def.line,
          def.endLine,
          def.name,
          def.signature,
          def.parent,
          `${nameWords(def.name)} ${def.name} ${def.signature}`,
        );
      }
      for (const window of file.windows) {
        insertChunk.run(file.path, 'text', window.startLine, window.endLine, null, null, null, window.text);
      }
      for (const ref of file.refs) insertRef.run(id, ref.line, ref.name);
      for (const ref of file.docRefs) insertDocRef.run(file.path, ref.line, ref.name);
    }
  });
  apply(files);
}

/** A file whose parse child died, with the content it had: the content decides when it is parsed again. */
export interface SkippedFile {
  path: string;
  sha256: string;
  mtimeMs: number;
  size: number;
}

/** Drops the rows of files that are gone from the repository or from the index scope, skipped ones included. */
export function removeFiles(db: Database, paths: string[]): void {
  const remove = db.transaction((batch: string[]) => {
    for (const path of batch) {
      dropRows(db, path);
      db.prepare(DELETE_SKIPPED).run(path);
    }
  });
  remove(paths);
}

/**
 * Records files whose parse child died. Their rows are dropped, so a changed file does not keep answering with its old
 * definitions, and each is stored as skipped with the content it had.
 */
export function markSkipped(db: Database, files: SkippedFile[]): void {
  const upsertSkipped = db.prepare(
    'INSERT INTO skipped_files (path, sha256, mtime_ms, size) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256, mtime_ms = excluded.mtime_ms, size = excluded.size',
  );
  const mark = db.transaction((batch: SkippedFile[]) => {
    for (const file of batch) {
      dropRows(db, file.path);
      upsertSkipped.run(file.path, file.sha256, file.mtimeMs, file.size);
    }
  });
  mark(files);
}

/** Stores the stat of skipped files whose content did not change, so they are not stat-ed as changed again. */
export function touchSkipped(db: Database, files: SkippedFile[]): void {
  const touch = db.prepare('UPDATE skipped_files SET mtime_ms = ?, size = ? WHERE path = ?');
  const apply = db.transaction((batch: SkippedFile[]) => {
    for (const file of batch) touch.run(file.mtimeMs, file.size, file.path);
  });
  apply(files);
}

function dropRows(db: Database, path: string): void {
  db.prepare(DELETE_CHUNKS).run(path);
  db.prepare(DELETE_REFS).run(path);
  db.prepare(DELETE_DOC_REFS).run(path);
  db.prepare(DELETE_FILE).run(path);
}

/** A definition or a text window. name, signature and parent are null for a window. */
export interface ChunkRow {
  id: number;
  path: string;
  kind: 'def' | 'text';
  startLine: number;
  endLine: number;
  name: string | null;
  signature: string | null;
  parent: string | null;
  body: string;
}

const CHUNK_COLUMNS =
  'id, path, kind, start_line AS startLine, end_line AS endLine, name, signature, parent, body';

/** FTS5 match over the bodies of the chunks, best matches first. `match` is an FTS5 expression. */
/** The best chunks that match; with a pathPrefix, only chunks whose path starts with it, before the limit applies. */
export function searchChunks(db: Database, match: string, limit: number, pathPrefix: string | null = null): ChunkRow[] {
  return db
    .prepare(
      'SELECT c.id, c.path, c.kind, c.start_line AS startLine, c.end_line AS endLine, c.name, c.signature, c.parent, c.body FROM chunks_fts JOIN chunks c ON c.id = chunks_fts.rowid WHERE chunks_fts MATCH ? AND (? IS NULL OR substr(c.path, 1, length(?)) = ?) ORDER BY bm25(chunks_fts) LIMIT ?',
    )
    .all(match, pathPrefix, pathPrefix, pathPrefix, limit) as ChunkRow[];
}

export function defsNamed(db: Database, name: string): ChunkRow[] {
  return db
    .prepare(`SELECT ${CHUNK_COLUMNS} FROM chunks WHERE kind = 'def' AND name = ? ORDER BY path, start_line`)
    .all(name) as ChunkRow[];
}

export function defsInFile(db: Database, path: string): ChunkRow[] {
  return db
    .prepare(`SELECT ${CHUNK_COLUMNS} FROM chunks WHERE kind = 'def' AND path = ? ORDER BY start_line`)
    .all(path) as ChunkRow[];
}

/** The innermost definition whose lines contain `line`, or null. */
export function enclosingDef(db: Database, path: string, line: number): ChunkRow | null {
  const row = db
    .prepare(
      `SELECT ${CHUNK_COLUMNS} FROM chunks WHERE kind = 'def' AND path = ? AND start_line <= ? AND end_line >= ? ORDER BY (end_line - start_line) ASC LIMIT 1`,
    )
    .get(path, line, line) as ChunkRow | undefined;
  return row ?? null;
}

/** The text window that contains `line`, or null. */
export function windowAt(db: Database, path: string, line: number): ChunkRow | null {
  const row = db
    .prepare(
      `SELECT ${CHUNK_COLUMNS} FROM chunks WHERE kind = 'text' AND path = ? AND start_line <= ? AND end_line >= ? ORDER BY start_line LIMIT 1`,
    )
    .get(path, line, line) as ChunkRow | undefined;
  return row ?? null;
}

export interface RefRow {
  path: string;
  line: number;
  name: string;
}

export function refsNamed(db: Database, name: string): RefRow[] {
  return db
    .prepare(
      'SELECT f.path AS path, r.line AS line, r.name AS name FROM refs r JOIN files f ON f.id = r.file_id WHERE r.name = ? ORDER BY f.path, r.line',
    )
    .all(name) as RefRow[];
}

export function refsInRange(db: Database, path: string, fromLine: number, toLine: number): RefRow[] {
  return db
    .prepare(
      'SELECT f.path AS path, r.line AS line, r.name AS name FROM files f JOIN refs r ON r.file_id = f.id WHERE f.path = ? AND r.line >= ? AND r.line <= ? ORDER BY r.line, r.id',
    )
    .all(path, fromLine, toLine) as RefRow[];
}

export function docRefsNamed(db: Database, name: string): RefRow[] {
  return db.prepare('SELECT path, line, name FROM doc_refs WHERE name = ? ORDER BY path, line').all(name) as RefRow[];
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'what', 'how', 'why', 'when', 'where', 'which',
  'are', 'was', 'were', 'has', 'have', 'not', 'but', 'can', 'could', 'should', 'would', 'will', 'please', 'thanks',
  'thank', 'fix', 'add', 'make', 'change', 'update', 'implement', 'write', 'use', 'want', 'need', 'help',
  'its', 'our', 'your', 'all', 'any', 'some', 'does', 'did', 'let', 'just', 'also', 'then', 'there', 'here',
]);
const MAX_TERMS = 12;

/** The words of a request that a lookup uses: lower case, at least three letters, no stop words. */
export function searchTerms(query: string): string[] {
  const terms: string[] = [];
  for (const word of query.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length < 3 || STOPWORDS.has(word) || terms.includes(word)) continue;
    terms.push(word);
    if (terms.length === MAX_TERMS) break;
  }
  return terms;
}

/**
 * Name split at camel case and underscores, lower case: retryUpload -> "retry upload", HTTPServer -> "http server",
 * parseJSONResponse -> "parse json response".
 */
export function nameWords(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_$]+/g, ' ')
    .toLowerCase();
}
