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

import { createRequire } from 'module';
import { quoteSqliteIdentifier, resolveOrderClause, validateSqliteReadQuery, validateWhereClause } from '../sqlite-sql.js';

export const SQLITE_ENGINES = ['node:sqlite', 'better-sqlite3'] as const;
export type SqliteEngine = (typeof SQLITE_ENGINES)[number];

const INSTALL_ADVICE = 'Run `npm rebuild better-sqlite3` or use Node 22.16 or later.';
/** Longest text of one value in a result; the caller cuts the table cells further. */
const VALUE_CHARS = 200;
/** Raw result bytes one read holds before it stops reading rows; the caller cuts the framed text far below this. */
const RAW_RESULT_BYTES = 1024 * 1024;
const USER_TABLE_FILTER = "type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'";
/** The names that SQLite resolves to the hidden row identifier when no column shadows them. */
const ROWID_ALIASES = ['rowid', '_rowid_', 'oid'] as const;
/** The range SQLite can bind as an integer. */
const SQLITE_INT_MIN = -(2n ** 63n);
const SQLITE_INT_MAX = 2n ** 63n - 1n;

export type SqliteOperation =
  | { op: 'list'; path: string }
  | { op: 'table'; path: string; table: string; where?: string; order?: string; limit: number; offset: number }
  | { op: 'row'; path: string; table: string; key: string }
  | { op: 'query'; path: string; sql: string; maxRows: number };

export type SqliteOperationResult =
  | { kind: 'list'; tables: Array<{ name: string; rowCount: number | null }> }
  | { kind: 'table'; schema: string; columns: string[]; rows: string[][]; totalCount: number }
  | { kind: 'row'; columns: string[]; row: string[] | null }
  | { kind: 'query'; columns: string[]; rows: string[][]; truncated: boolean };

type Binding = string | number | bigint | null;
type Row = Record<string, unknown>;

interface SqliteStatement {
  all(...params: Binding[]): Row[];
  get(...params: Binding[]): Row | undefined;
  iterate(...params: Binding[]): Iterable<Row>;
  columns(): Array<{ name: string }>;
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

type OpenDatabase = (path: string) => SqliteConnection;

const requireEngine = createRequire(import.meta.url);

const ENGINE_OPENERS: Record<SqliteEngine, () => OpenDatabase> = {
  'node:sqlite': () => {
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_NODE_SQLITE_LOAD_FAILURE === '1') {
      throw new Error('simulated node:sqlite load failure');
    }
    const { DatabaseSync } = requireEngine('node:sqlite') as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteConnection;
    };
    // StatementSync.columns() arrived in Node 22.16. Without it a duplicate result column cannot be seen, so an older
    // Node is left to better-sqlite3.
    const probe = new DatabaseSync(':memory:', { readOnly: false });
    const hasColumns = typeof (probe.prepare('SELECT 1') as { columns?: unknown }).columns === 'function';
    probe.close();
    if (!hasColumns) throw new Error('node:sqlite has no StatementSync.columns() before Node 22.16');
    return (path) => new DatabaseSync(path, { readOnly: true });
  },
  'better-sqlite3': () => {
    if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
      throw new Error('simulated native binding load failure');
    }
    const Database = requireEngine('better-sqlite3') as new (
      path: string,
      options: { readonly: boolean; fileMustExist: boolean },
    ) => SqliteConnection;
    return (path) => new Database(path, { readonly: true, fileMustExist: true });
  },
};

/** True when the engine module loads in this process. It does not open a database. */
export function isEngineAvailable(engine: SqliteEngine): boolean {
  try {
    ENGINE_OPENERS[engine]();
    return true;
  } catch {
    return false;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function enforceQueryOnly(db: SqliteConnection): void {
  db.exec('PRAGMA query_only = ON');
  const row = db.prepare('PRAGMA query_only').get();
  if (Number(row?.query_only) !== 1) {
    throw new Error('SQLite read connection could not enable query-only mode');
  }
}

/**
 * Opens the file read-only with the first engine that loads. An engine that does not load is skipped; an error while
 * opening the file is the answer, not a reason to try the next engine.
 */
export function openSqliteDatabase(path: string, engines: readonly SqliteEngine[] = SQLITE_ENGINES): SqliteConnection {
  const problems: string[] = [];
  for (const engine of engines) {
    let openDatabase: OpenDatabase;
    try {
      openDatabase = ENGINE_OPENERS[engine]();
    } catch (error) {
      problems.push(`${engine}: ${messageOf(error)}`);
      continue;
    }
    const db = openDatabase(path);
    try {
      enforceQueryOnly(db);
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }
  throw new Error(`No SQLite engine can read the database (${problems.join('; ')}). ${INSTALL_ADVICE}`);
}

/** The display text of one value. Long text is cut here; BLOB values show their size only. */
function displayValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (value instanceof Uint8Array) return `<BLOB ${value.byteLength} bytes>`;
  if (typeof value === 'string') return value.length > VALUE_CHARS ? `${value.slice(0, VALUE_CHARS)}…` : value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? String(value);
}

/** The size of one value before its display text is cut. */
function rawValueBytes(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (value instanceof Uint8Array) return value.byteLength;
  return 0;
}

/**
 * Reads rows into display text, one raw row at a time, and stops at the row cap or the raw-byte budget. The first row is
 * shown even when it alone is over the budget: the caller still sees its BLOB size or cut text.
 */
function collectRows(
  statement: SqliteStatement,
  columns: readonly string[],
  maxRows: number,
): { rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let bytes = 0;
  let truncated = false;
  for (const row of statement.iterate()) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    const rowBytes = columns.reduce((sum, column) => sum + rawValueBytes(row[column]), 0);
    if (rows.length > 0 && bytes + rowBytes > RAW_RESULT_BYTES) {
      truncated = true;
      break;
    }
    bytes += rowBytes;
    rows.push(columns.map((column) => displayValue(row[column])));
  }
  return { rows, truncated };
}

/** True when the key is an integer that SQLite can bind: a signed 64-bit value. */
function isSqliteInteger(key: string): boolean {
  const trimmed = key.trim();
  if (!/^-?\d+$/.test(trimmed)) return false;
  const value = BigInt(trimmed);
  return value >= SQLITE_INT_MIN && value <= SQLITE_INT_MAX;
}

function coerceIntegerKey(key: string, label: string): number | bigint {
  const trimmed = key.trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`${label} must be an integer; got '${key}'`);
  const asNumber = Number.parseInt(trimmed, 10);
  if (Number.isSafeInteger(asNumber)) return asNumber;
  const asBigInt = BigInt(trimmed);
  if (asBigInt < SQLITE_INT_MIN || asBigInt > SQLITE_INT_MAX) {
    throw new Error(`${label} must fit a signed 64-bit integer; got '${key}'`);
  }
  return asBigInt;
}

/** The key as the primary key column type expects it, so an integer key compares as an integer. */
function coerceLookupValue(key: string, type: string): Binding {
  const normalized = type.trim().toUpperCase();
  // A non-STRICT table stores text in an INT column as text: only INTEGER PRIMARY KEY is a rowid alias. An integer key
  // compares as an integer, and any other key is the text to look up.
  if (normalized.includes('INT')) {
    return isSqliteInteger(key) ? coerceIntegerKey(key, `Primary key '${key}'`) : key;
  }
  if (normalized.includes('REAL') || normalized.includes('FLOA') || normalized.includes('DOUB')) {
    const parsed = Number(key);
    if (Number.isFinite(parsed)) return parsed;
  }
  return key;
}

/**
 * The values to try, in order, for a primary key lookup. A column with no declared type or a BLOB type has no type
 * affinity: an integer stored there does not match the text '2'. So an integer-looking key is tried as an integer first,
 * then as text.
 */
function lookupCandidates(key: string, type: string): Binding[] {
  const normalized = type.trim().toUpperCase();
  if ((normalized === '' || normalized.includes('BLOB')) && isSqliteInteger(key)) {
    return [coerceIntegerKey(key, `Primary key '${key}'`), key];
  }
  return [coerceLookupValue(key, type)];
}

/**
 * Prepares a statement whose integers come back exact: as BigInt above 2^53. node:sqlite raises ERR_OUT_OF_RANGE for them
 * by default, and better-sqlite3 returns the rounded number. Only the row statements use it; the counts and PRAGMA
 * checks keep numbers.
 */
function prepareExact(db: SqliteConnection, sql: string): SqliteStatement {
  const statement = db.prepare(sql);
  if (statement.setReadBigInts) statement.setReadBigInts(true);
  else statement.safeIntegers?.(true);
  return statement;
}

function assertCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

interface MasterRow {
  name: string;
  sql: string | null;
}

interface ColumnInfo {
  name: string;
  type: string;
  pk: number;
}

function tableMaster(db: SqliteConnection, table: string): MasterRow {
  const row = db
    .prepare(`SELECT name, sql FROM sqlite_master WHERE ${USER_TABLE_FILTER} AND name = ?`)
    .get(table);
  if (!row) throw new Error(`SQLite table '${table}' not found`);
  return { name: String(row.name), sql: row.sql === null || row.sql === undefined ? null : String(row.sql) };
}

function tableColumns(db: SqliteConnection, table: string): ColumnInfo[] {
  // table_xinfo lists generated columns, which SELECT * returns. Only the hidden columns of virtual tables are left out.
  return db
    .prepare(`PRAGMA table_xinfo(${quoteSqliteIdentifier(table)})`)
    .all()
    .filter((row) => Number(row.hidden) !== 1)
    .map((row) => ({ name: String(row.name), type: String(row.type ?? ''), pk: Number(row.pk) }));
}

function listTables(db: SqliteConnection): SqliteOperationResult {
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} ORDER BY name COLLATE NOCASE`).all();
  const tables = names.map((row) => {
    const name = String(row.name);
    // A table that cannot be counted (for example a virtual table whose module is missing) stays in the list, with no count.
    try {
      const count = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteSqliteIdentifier(name)}`).get();
      return { name, rowCount: assertCount(Number(count?.count ?? 0), 'row count') };
    } catch {
      return { name, rowCount: null };
    }
  });
  return { kind: 'list', tables };
}

function readTable(db: SqliteConnection, operation: Extract<SqliteOperation, { op: 'table' }>): SqliteOperationResult {
  const master = tableMaster(db, operation.table);
  if (master.sql === null) throw new Error(`SQLite schema for table '${operation.table}' is unavailable`);
  const columns = tableColumns(db, operation.table).map((column) => column.name);
  const where = validateWhereClause(operation.where);
  const whereSql = where === undefined ? '' : ` WHERE ${where}`;
  const orderSql = resolveOrderClause(operation.order, columns);
  const from = quoteSqliteIdentifier(operation.table);
  const count = db.prepare(`SELECT COUNT(*) AS count FROM ${from}${whereSql}`).get();
  const limit = assertCount(operation.limit, 'limit');
  const offset = assertCount(operation.offset, 'offset');
  const statement = prepareExact(
    db,
    `SELECT * FROM ${from}${whereSql}${orderSql} LIMIT ${limit} OFFSET ${offset}`,
  );
  const { rows } = collectRows(statement, columns, limit);
  return {
    kind: 'table',
    schema: master.sql,
    columns,
    rows,
    totalCount: assertCount(Number(count?.count ?? 0), 'row count'),
  };
}

function readRow(db: SqliteConnection, table: string, key: string): SqliteOperationResult {
  tableMaster(db, table); // throws when the table does not exist
  const columns = tableColumns(db, table);
  const primary = columns.filter((column) => column.pk > 0).sort((left, right) => left.pk - right.pk);
  let clause: string;
  let bindings: Binding[];
  if (primary.length > 1) {
    throw new Error(`SQLite table '${table}' has a composite primary key; use 'where' instead`);
  }
  if (primary.length === 1) {
    clause = `${quoteSqliteIdentifier(primary[0].name)} = ?`;
    bindings = lookupCandidates(key, primary[0].type);
  } else {
    const alias = ROWID_ALIASES.find((name) => !columns.some((column) => column.name.toLowerCase() === name));
    if (alias === undefined) {
      throw new Error(`SQLite table '${table}' defines a column for every ROWID alias; use 'where' instead`);
    }
    clause = `${alias} = ?`;
    bindings = [coerceIntegerKey(key, 'SQLite ROWID')];
  }
  const names = columns.map((column) => column.name);
  const select = `SELECT * FROM ${quoteSqliteIdentifier(table)} WHERE ${clause} LIMIT 1`;
  let row: Row | undefined;
  for (const binding of bindings) {
    row = prepareExact(db, select).get(binding);
    if (row !== undefined) break;
  }
  return {
    kind: 'row',
    columns: names,
    row: row === undefined ? null : names.map((name) => displayValue(row?.[name])),
  };
}

/** Two result columns with one name cannot be read as objects: the second value would replace the first. */
function assertUniqueColumns(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) {
      throw new Error(
        `SQLite query result has two columns named '${name}'; give each column its own alias (for example SELECT u.id AS user_id, o.id AS order_id)`,
      );
    }
    seen.add(name);
  }
}

function runQuery(db: SqliteConnection, sql: string, maxRows: number): SqliteOperationResult {
  const statement = prepareExact(db, validateSqliteReadQuery(sql));
  const columns = statement.columns().map((column) => column.name);
  assertUniqueColumns(columns);
  const { rows, truncated } = collectRows(statement, columns, maxRows);
  return { kind: 'query', columns, rows, truncated };
}

/** Runs one operation on a fresh read-only connection, and closes it. */
export function runSqliteOperation(operation: SqliteOperation, engines?: readonly SqliteEngine[]): SqliteOperationResult {
  const db = openSqliteDatabase(operation.path, engines);
  try {
    switch (operation.op) {
      case 'list':
        return listTables(db);
      case 'table':
        return readTable(db, operation);
      case 'row':
        return readRow(db, operation.table, operation.key);
      case 'query':
        return runQuery(db, operation.sql, operation.maxRows);
    }
  } finally {
    db.close();
  }
}
