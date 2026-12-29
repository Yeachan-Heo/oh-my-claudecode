/**
 * The SQLite store of the semantic index, at <omcRoot>/state/semantic-index/index.db. A vector is a Float32 BLOB normalised
 * at write time, so a score is a dot product. The SQLite engine (better-sqlite3, or node:sqlite as the fallback) is loaded when a
 * store opens, not at import, so a missing native binding fails only the semantic index and not the server that imports this module.
 */

import type { Database } from 'better-sqlite3';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { formatSwallowedError } from '../../lib/swallowed-error.js';
import { loadSqliteEngine } from '../../../scripts/lib/sqlite-engine.mjs';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { displayText } from './embedder.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  model TEXT NOT NULL,
  dim INTEGER,
  last_run_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  mtime_ms REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  text TEXT NOT NULL,
  vec BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_by_path ON chunks(path);
`;

export interface StoredMeta {
  model: string;
  dim: number | null;
  lastRunAt: string;
}

export interface StoredChunk {
  startLine: number;
  endLine: number;
  text: string;
  vector: number[];
}

export interface VectorRow {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  vector: Float32Array;
}

/**
 * The path with its symbolic links resolved. A last part that does not exist yet is resolved through its parent, so a
 * state directory that is created later compares equal to its real path.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(canonicalPath(parent), basename(absolute));
  }
}

/**
 * The index file of a project: <omcRoot>/state/semantic-index/index.db. A root whose state directory is its own
 * <root>/.omc keeps index.db directly. Any other root (several repositories under one workspace marker, a submodule
 * that resolves to its superproject, a centralized state directory) keeps its file in a subdirectory named by a hash of
 * the root's real path, so a build of one root never prunes the rows of another and every spelling of one path gets
 * the same file. A centralized state directory is already per project, so the hash only adds one level there.
 */
export function semanticIndexDbPath(root: string): string {
  const omcRoot = getOmcRoot(root);
  const directory = join(omcRoot, 'state', 'semantic-index');
  const realRoot = canonicalPath(root);
  if (canonicalPath(omcRoot) === join(realRoot, '.omc')) return join(directory, 'index.db');
  return join(directory, createHash('sha256').update(realRoot).digest('hex').slice(0, 16), 'index.db');
}

/** Why the last automatic (SessionStart) build failed. `at` is an ISO time. */
export interface AutoBuildError {
  at: string;
  message: string;
}

function autoBuildErrorPath(dbPath: string): string {
  return join(dirname(dbPath), 'auto-build-error.json');
}

/** Records a failed automatic build next to the index. The next build that succeeds clears the record. */
export function writeAutoBuildError(
  dbPath: string,
  error: unknown,
  apiKey: string | undefined = process.env.OMC_SEMANTIC_API_KEY,
): void {
  mkdirSync(dirname(dbPath), { recursive: true });
  const message = displayText(formatSwallowedError(error), apiKey);
  const record: AutoBuildError = { at: new Date().toISOString(), message };
  writeFileSync(autoBuildErrorPath(dbPath), JSON.stringify(record));
}

export function clearAutoBuildError(dbPath: string): void {
  rmSync(autoBuildErrorPath(dbPath), { force: true });
}

/** The record of the last failed automatic build, or null. A record that cannot be read counts as none. */
export function readAutoBuildError(dbPath: string): AutoBuildError | null {
  try {
    const record = JSON.parse(readFileSync(autoBuildErrorPath(dbPath), 'utf8')) as Partial<AutoBuildError>;
    return typeof record.at === 'string' && typeof record.message === 'string'
      ? { at: record.at, message: record.message }
      : null;
  } catch {
    return null;
  }
}

/** Opens the store, creating the file and the schema when they do not exist. The caller closes it. */
export function openStore(dbPath: string): Database {
  mkdirSync(dirname(dbPath), { recursive: true });
  // The semantic index does not use FTS5, so a better-sqlite3 build without it still opens.
  const { Database: DatabaseConstructor, reason } = loadSqliteEngine({ requireFts5: false });
  if (!DatabaseConstructor) throw new Error(reason ?? 'no SQLite engine is available');
  const db = new DatabaseConstructor(dbPath);
  // The busy timeout comes first: the switch to WAL takes a lock that a concurrent open may hold.
  db.pragma('busy_timeout = 5000');
  db.pragma('journal_mode = WAL');
  db.exec(SCHEMA);
  return db;
}

/** Opens an existing store for reading. Returns null when there is no index file, so reading never creates one. */
export function openExistingStore(dbPath: string): Database | null {
  return existsSync(dbPath) ? openStore(dbPath) : null;
}

/** The vector scaled to unit length, as Float32 (a zero vector stays zero). */
export function normalizeVector(vector: number[]): Float32Array {
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  const scale = norm === 0 ? 1 : 1 / norm;
  return Float32Array.from(vector, (value) => value * scale);
}

function encodeVector(vector: number[]): Buffer {
  return Buffer.from(normalizeVector(vector).buffer);
}

export function decodeVector(bytes: Buffer): Float32Array {
  // One copy into an aligned buffer: a BLOB view is not guaranteed to be 4-byte aligned.
  const vector = new Float32Array(bytes.length / 4);
  new Uint8Array(vector.buffer).set(bytes);
  return vector;
}

export function readMeta(db: Database): StoredMeta | null {
  const row = db.prepare('SELECT model, dim, last_run_at AS lastRunAt FROM meta WHERE id = 1').get() as
    | { model: string; dim: number | null; lastRunAt: string }
    | undefined;
  return row ?? null;
}

export function writeMeta(db: Database, meta: StoredMeta): void {
  db.prepare(
    `INSERT INTO meta (id, model, dim, last_run_at) VALUES (1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET model = excluded.model, dim = excluded.dim, last_run_at = excluded.last_run_at`,
  ).run(meta.model, meta.dim, meta.lastRunAt);
}

export function indexedFileHashes(db: Database): Map<string, string> {
  const rows = db.prepare('SELECT path, sha256 FROM files').all() as Array<{ path: string; sha256: string }>;
  return new Map(rows.map((row) => [row.path, row.sha256]));
}

/** Replaces the chunks of one file and records its hash, in one transaction. */
export function replaceFile(
  db: Database,
  file: { path: string; sha256: string; mtimeMs: number; chunks: StoredChunk[] },
): void {
  const insertChunk = db.prepare(
    'INSERT INTO chunks (path, start_line, end_line, text, vec) VALUES (?, ?, ?, ?, ?)',
  );
  const write = db.transaction(() => {
    db.prepare('DELETE FROM chunks WHERE path = ?').run(file.path);
    db.prepare(
      `INSERT INTO files (path, sha256, mtime_ms) VALUES (?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET sha256 = excluded.sha256, mtime_ms = excluded.mtime_ms`,
    ).run(file.path, file.sha256, file.mtimeMs);
    for (const chunk of file.chunks) {
      insertChunk.run(file.path, chunk.startLine, chunk.endLine, chunk.text, encodeVector(chunk.vector));
    }
  });
  write();
}

/** Removes the files and their chunks, in one transaction. */
export function deleteFiles(db: Database, paths: string[]): void {
  const remove = db.transaction(() => {
    for (const path of paths) {
      db.prepare('DELETE FROM chunks WHERE path = ?').run(path);
      db.prepare('DELETE FROM files WHERE path = ?').run(path);
    }
  });
  remove();
}

export function countRows(db: Database): { files: number; chunks: number } {
  const files = (db.prepare('SELECT COUNT(*) AS n FROM files').get() as { n: number }).n;
  const chunks = (db.prepare('SELECT COUNT(*) AS n FROM chunks').get() as { n: number }).n;
  return { files, chunks };
}

/** Every chunk's location and vector, without its text: the search scores these and then reads the text of the hits. */
export function loadVectorRows(db: Database): VectorRow[] {
  const rows = db
    .prepare('SELECT id, path, start_line AS startLine, end_line AS endLine, vec FROM chunks ORDER BY id')
    .all() as Array<{ id: number; path: string; startLine: number; endLine: number; vec: Buffer }>;
  return rows.map((row) => ({
    id: row.id,
    path: row.path,
    startLine: row.startLine,
    endLine: row.endLine,
    vector: decodeVector(row.vec),
  }));
}

/**
 * The text of the chunk a search read, or null when a build replaced it since. SQLite can give a deleted chunk's id to a
 * new one, so the id alone is not enough: the row must still have the file, the line range and the vector that were read.
 */
export function chunkText(db: Database, chunk: VectorRow): string | null {
  const row = db
    .prepare('SELECT text FROM chunks WHERE id = ? AND path = ? AND start_line = ? AND end_line = ? AND vec = ?')
    .get(
      chunk.id,
      chunk.path,
      chunk.startLine,
      chunk.endLine,
      Buffer.from(chunk.vector.buffer, chunk.vector.byteOffset, chunk.vector.byteLength),
    ) as { text: string } | undefined;
  return row === undefined ? null : row.text;
}

/** The paths of the indexed files, sorted. Empty when there is no index. */
export function indexedPaths(dbPath: string): string[] {
  const db = openExistingStore(dbPath);
  if (db === null) return [];
  try {
    return (db.prepare('SELECT path FROM files ORDER BY path').all() as Array<{ path: string }>).map((row) => row.path);
  } finally {
    db.close();
  }
}

/** The stored chunks without their vectors, in file order. Empty when there is no index. */
export function readIndexedChunks(dbPath: string): Array<{ path: string; startLine: number; endLine: number; text: string }> {
  const db = openExistingStore(dbPath);
  if (db === null) return [];
  try {
    return db
      .prepare('SELECT path, start_line AS startLine, end_line AS endLine, text FROM chunks ORDER BY id')
      .all() as Array<{ path: string; startLine: number; endLine: number; text: string }>;
  } finally {
    db.close();
  }
}
