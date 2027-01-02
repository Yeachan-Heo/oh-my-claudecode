/**
 * Shared SQLite FTS5 store.
 *
 * Opens a database through the shared engine (scripts/lib/sqlite-engine.mjs): better-sqlite3, or node:sqlite where it is
 * built in, whichever has FTS5 (the native binding may be missing in a plugin cache, see mode-state-io.ts). Consumers own
 * their schema and version; this module only opens and reports a clear error when no engine has FTS5.
 */

import { existsSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { loadSqliteEngine, type SqliteEngine } from '../../scripts/lib/sqlite-engine.mjs';

type Database = import('better-sqlite3').Database;

/** The store cannot be used: no SQLite engine opens with FTS5. */
export class FtsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FtsUnavailableError';
  }
}

export interface FtsDatabase {
  readonly db: Database;
  close(): void;
}

function engineConstructor(): NonNullable<SqliteEngine['Database']> {
  const { Database: DatabaseConstructor, reason } = loadSqliteEngine();
  if (!DatabaseConstructor) throw new FtsUnavailableError(reason ?? 'no SQLite engine with FTS5 is available');
  return DatabaseConstructor;
}

/**
 * Open (creating the directory and file when missing) a database in the given
 * journal mode, WAL by default. Throws FtsUnavailableError when no engine has FTS5.
 */
export function openFtsDatabase(path: string, journalMode: 'WAL' | 'DELETE' = 'WAL'): FtsDatabase {
  const DatabaseConstructor = engineConstructor();
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseConstructor(path);
  try {
    db.pragma(`journal_mode = ${journalMode}`);
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, close: () => db.close() };
}

/**
 * Open an existing database for reading. A missing file is an error: neither the file nor its directory is created, and the
 * journal mode is not touched. The file is opened read-only by the engine, and a write is refused on both engines: node:sqlite
 * also sets `query_only`, because Node releases before 22.12 ignore the read-only option. A WAL index can gain its -wal and -shm
 * files while the handle is open, because SQLite creates them for a reader when the directory is writable, and they may stay
 * after the handle is closed.
 */
export function openFtsDatabaseReadOnly(path: string): FtsDatabase {
  const DatabaseConstructor = engineConstructor();
  if (!existsSync(path)) throw new Error('the index file does not exist');
  const db = new DatabaseConstructor(path, { readonly: true, fileMustExist: true });
  return { db, close: () => db.close() };
}
