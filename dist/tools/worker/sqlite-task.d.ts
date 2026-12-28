/**
 * The database work of the sqlite_read tool. Both SQLite engines are synchronous, so a query can run for a long time and
 * block its thread. This module does not own a thread or a process: a caller must run it where it can be stopped. The
 * worker-thread entry (src/tools/worker/entry.ts) does not register this task, because a worker thread cannot be stopped
 * while native code runs. The child-process entry of the next PR of the stack registers it.
 *
 * Engines: node:sqlite first (built into Node 22.16 and later, where StatementSync.columns() exists), then better-sqlite3.
 * Each loads at the first open, so a server that never reads a database never loads either. Every connection is read-only
 * and runs with `PRAGMA query_only = ON`, checked before the first query.
 */
export declare const SQLITE_ENGINES: readonly ["node:sqlite", "better-sqlite3"];
export type SqliteEngine = (typeof SQLITE_ENGINES)[number];
export type SqliteOperation = {
    op: 'list';
    path: string;
} | {
    op: 'table';
    path: string;
    table: string;
    where?: string;
    order?: string;
    limit: number;
    offset: number;
} | {
    op: 'row';
    path: string;
    table: string;
    key: string;
} | {
    op: 'query';
    path: string;
    sql: string;
    maxRows: number;
};
export type SqliteOperationResult = {
    kind: 'list';
    tables: Array<{
        name: string;
        rowCount: number | null;
    }>;
} | {
    kind: 'table';
    schema: string;
    columns: string[];
    rows: string[][];
    totalCount: number;
} | {
    kind: 'row';
    columns: string[];
    row: string[] | null;
} | {
    kind: 'query';
    columns: string[];
    rows: string[][];
    truncated: boolean;
};
type Binding = string | number | bigint | null;
type Row = Record<string, unknown>;
interface SqliteStatement {
    all(...params: Binding[]): Row[];
    get(...params: Binding[]): Row | undefined;
    iterate(...params: Binding[]): Iterable<Row>;
    columns(): Array<{
        name: string;
    }>;
    /** node:sqlite: integers come back as BigInt above 2^53 when enabled. */
    setReadBigInts?(enabled: boolean): void;
    /** better-sqlite3: integers come back as BigInt when enabled. */
    safeIntegers?(enabled: boolean): unknown;
}
interface SqliteConnection {
    exec(sql: string): void;
    prepare(sql: string): SqliteStatement;
    close(): void;
}
/** True when the engine module loads in this process. It does not open a database. */
export declare function isEngineAvailable(engine: SqliteEngine): boolean;
/**
 * Opens the file read-only with the first engine that loads. An engine that does not load is skipped; an error while
 * opening the file is the answer, not a reason to try the next engine.
 */
export declare function openSqliteDatabase(path: string, engines?: readonly SqliteEngine[]): SqliteConnection;
/** Runs one operation on a fresh read-only connection, and closes it. */
export declare function runSqliteOperation(operation: SqliteOperation, engines?: readonly SqliteEngine[]): SqliteOperationResult;
export {};
