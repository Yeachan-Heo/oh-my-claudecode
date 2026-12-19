/**
 * The database work of the sqlite_read tool. It runs in a child process of the tool worker bundle (see
 * src/tools/run-in-worker.ts), because both SQLite engines are synchronous and a query can run for a long time: the
 * child is killed at the time limit, and a worker thread could not be.
 *
 * Engines: node:sqlite first (built into Node 22.13 and later), then better-sqlite3. Each loads at the first open, so a
 * server that never reads a database never loads either. Every connection is read-only and runs with
 * `PRAGMA query_only = ON`, checked before the first query.
 */

import { createRequire } from 'module';
import { quoteSqliteIdentifier, resolveOrderClause, validateSqliteReadQuery, validateWhereClause } from '../sqlite-sql.js';

export const SQLITE_ENGINES = ['node:sqlite', 'better-sqlite3'] as const;
export type SqliteEngine = (typeof SQLITE_ENGINES)[number];

const INSTALL_ADVICE = 'Run `npm rebuild better-sqlite3` or use Node 22.13 or later.';
/** Longest text of one value in a result; the caller cuts the table cells further. */
const VALUE_CHARS = 200;
const USER_TABLE_FILTER = "type = 'table' AND name NOT LIKE 'sqlite!_%' ESCAPE '!'";

export type SqliteOperation =
  | { op: 'list'; path: string }
  | { op: 'table'; path: string; table: string; where?: string; order?: string; limit: number; offset: number }
  | { op: 'row'; path: string; table: string; key: string }
  | { op: 'query'; path: string; sql: string; maxRows: number };

export type SqliteOperationResult =
  | { kind: 'list'; tables: Array<{ name: string; rowCount: number }> }
  | { kind: 'table'; schema: string; columns: string[]; rows: string[][]; totalCount: number }
  | { kind: 'row'; columns: string[]; row: string[] | null }
  | { kind: 'query'; columns: string[]; rows: string[][]; truncated: boolean };

type Binding = string | number | bigint | null;
type Row = Record<string, unknown>;

interface SqliteStatement {
  all(...params: Binding[]): Row[];
  get(...params: Binding[]): Row | undefined;
  iterate(...params: Binding[]): Iterable<Row>;
  columns?(): Array<{ name: string }>;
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
    const { DatabaseSync } = requireEngine('node:sqlite') as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteConnection;
    };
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

function coerceIntegerKey(key: string, label: string): number | bigint {
  const trimmed = key.trim();
  if (!/^-?\d+$/.test(trimmed)) throw new Error(`${label} must be an integer; got '${key}'`);
  const asNumber = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(asNumber) ? asNumber : BigInt(trimmed);
}

/** The key as the primary key column type expects it, so an integer key compares as an integer. */
function coerceLookupValue(key: string, type: string): Binding {
  const normalized = type.trim().toUpperCase();
  if (normalized.includes('INT')) return coerceIntegerKey(key, `Primary key '${key}'`);
  if (normalized.includes('REAL') || normalized.includes('FLOA') || normalized.includes('DOUB')) {
    const parsed = Number(key);
    if (Number.isFinite(parsed)) return parsed;
  }
  return key;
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
  return db
    .prepare(`PRAGMA table_info(${quoteSqliteIdentifier(table)})`)
    .all()
    .map((row) => ({ name: String(row.name), type: String(row.type ?? ''), pk: Number(row.pk) }));
}

function listTables(db: SqliteConnection): SqliteOperationResult {
  const names = db.prepare(`SELECT name FROM sqlite_master WHERE ${USER_TABLE_FILTER} ORDER BY name COLLATE NOCASE`).all();
  const tables = names.map((row) => {
    const name = String(row.name);
    const count = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteSqliteIdentifier(name)}`).get();
    return { name, rowCount: assertCount(Number(count?.count ?? 0), 'row count') };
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
  const rows = prepareExact(
    db,
    `SELECT * FROM ${from}${whereSql}${orderSql} LIMIT ${assertCount(operation.limit, 'limit')} OFFSET ${assertCount(operation.offset, 'offset')}`,
  ).all();
  return {
    kind: 'table',
    schema: master.sql,
    columns,
    rows: rows.map((row) => columns.map((column) => displayValue(row[column]))),
    totalCount: assertCount(Number(count?.count ?? 0), 'row count'),
  };
}

function readRow(db: SqliteConnection, table: string, key: string): SqliteOperationResult {
  const master = tableMaster(db, table);
  const columns = tableColumns(db, table);
  const primary = columns.filter((column) => column.pk > 0).sort((left, right) => left.pk - right.pk);
  let clause: string;
  let binding: Binding;
  if (primary.length > 1) {
    throw new Error(`SQLite table '${table}' has a composite primary key; use 'where' instead`);
  }
  if (primary.length === 1) {
    clause = `${quoteSqliteIdentifier(primary[0].name)} = ?`;
    binding = coerceLookupValue(key, primary[0].type);
  } else {
    if (/\bWITHOUT\s+ROWID\b/i.test(master.sql ?? '')) {
      throw new Error(`SQLite table '${table}' does not expose ROWID; use 'where' instead`);
    }
    clause = 'rowid = ?';
    binding = coerceIntegerKey(key, 'SQLite ROWID');
  }
  const names = columns.map((column) => column.name);
  const row = prepareExact(db, `SELECT * FROM ${quoteSqliteIdentifier(table)} WHERE ${clause} LIMIT 1`).get(binding);
  return {
    kind: 'row',
    columns: names,
    row: row === undefined ? null : names.map((name) => displayValue(row[name])),
  };
}

function runQuery(db: SqliteConnection, sql: string, maxRows: number): SqliteOperationResult {
  const statement = prepareExact(db, validateSqliteReadQuery(sql));
  const rows: Row[] = [];
  let truncated = false;
  // Streams the rows and stops one past the cap, so a huge result is never built in full.
  for (const row of statement.iterate()) {
    if (rows.length >= maxRows) {
      truncated = true;
      break;
    }
    rows.push(row);
  }
  const columns =
    typeof statement.columns === 'function'
      ? statement.columns().map((column) => column.name)
      : rows.length > 0
        ? Object.keys(rows[0])
        : [];
  return {
    kind: 'query',
    columns,
    rows: rows.map((row) => columns.map((column) => displayValue(row[column]))),
    truncated,
  };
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
