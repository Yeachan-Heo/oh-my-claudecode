/**
 * Shared SQLite FTS5 store.
 *
 * Opens a database through the shared engine (scripts/lib/sqlite-engine.mjs): better-sqlite3, or node:sqlite where it is
 * built in, whichever has FTS5 (the native binding may be missing in a plugin cache, see mode-state-io.ts). Consumers own
 * their schema and version; this module only opens and reports a clear error when no engine has FTS5.
 */
type Database = import('better-sqlite3').Database;
/** The store cannot be used: no SQLite engine opens with FTS5. */
export declare class FtsUnavailableError extends Error {
    constructor(message: string);
}
export interface FtsDatabase {
    readonly db: Database;
    close(): void;
}
/**
 * Open (creating the directory and file when missing) a database in the given
 * journal mode, WAL by default. Throws FtsUnavailableError when no engine has FTS5.
 */
export declare function openFtsDatabase(path: string, journalMode?: 'WAL' | 'DELETE'): FtsDatabase;
export {};
