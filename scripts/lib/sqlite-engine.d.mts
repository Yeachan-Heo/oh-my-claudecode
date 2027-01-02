/** Types of sqlite-engine.mjs (the TypeScript sources import it). */

import type { Database } from 'better-sqlite3';

/**
 * The engine of this process. `Database` is the constructor, or null when no engine has FTS5; its `readonly` option opens the file
 * read-only, and `fileMustExist` is honored by better-sqlite3 only (node:sqlite callers check the file first). The instances take the
 * better-sqlite3 surface the stores use (prepare, exec, pragma, transaction, close); `transaction` is a callable with
 * `deferred`, `immediate` and `exclusive` variants, as in better-sqlite3. `reason` is the better-sqlite3 problem for the user
 * (null when better-sqlite3 works), and the reason the stores are off when `Database` is null.
 */
export interface SqliteEngine {
  Database: (new (path: string, options?: { readonly?: boolean; fileMustExist?: boolean }) => Database) | null;
  engine: 'better-sqlite3' | 'node:sqlite' | null;
  reason: string | null;
}

/** `requireFts5: false` skips the FTS5 probe (the semantic index does not use FTS5). */
export function loadSqliteEngine(options?: { requireFts5?: boolean }): SqliteEngine;

/**
 * The SQLite error code of an error (`SQLITE_BUSY`, `SQLITE_LOCKED`, `SQLITE_READONLY`, `SQLITE_CORRUPT`, `SQLITE_CANTOPEN`,
 * `SQLITE_NOTADB`, or another name better-sqlite3 gives), or '' when it names none.
 */
export function sqliteErrorCode(error: unknown): string;
