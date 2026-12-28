/**
 * Shared SQLite FTS5 store.
 *
 * Opens a database through an optional better-sqlite3 load (the native
 * binding may be missing in a plugin cache, see mode-state-io.ts) and checks
 * that the SQLite build has FTS5. Consumers own their schema and version; this
 * module only opens, probes and reports a clear error when FTS5 is unusable.
 */
type Database = import('better-sqlite3').Database;
/** The store cannot be used: the binding did not load or the build has no FTS5. */
export declare class FtsUnavailableError extends Error {
    constructor(message: string);
}
export interface FtsDatabase {
    readonly db: Database;
    close(): void;
}
/**
 * Open (creating the directory and file when missing) a database in the given
 * journal mode, WAL by default, and confirm that FTS5 is compiled in. Throws
 * FtsUnavailableError otherwise.
 */
export declare function openFtsDatabase(path: string, journalMode?: 'WAL' | 'DELETE'): FtsDatabase;
export {};
