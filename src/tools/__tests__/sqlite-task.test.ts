import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isEngineAvailable, openSqliteDatabase, runSqliteOperation, SQLITE_ENGINES, type SqliteEngine } from '../worker/sqlite-task.js';

// node:sqlite is skipped where Node has no built-in SQLite. better-sqlite3 is a dependency: it must load, so it never skips.
const engineTest = (engine: SqliteEngine) => (engine === 'node:sqlite' && !isEngineAvailable(engine) ? it.skip : it);

let dir: string;
let usersDb: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-sqlite-task-'));
  usersDb = join(dir, 'users.db');
  const db = new Database(usersDb);
  db.exec(
    'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); ' +
      "INSERT INTO users (name) VALUES ('ann'), ('bob'), ('cy');",
  );
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.each(SQLITE_ENGINES)('sqlite task on %s', (engine) => {
  const run = engineTest(engine);
  const engines = [engine];

  run('lists the user tables with their row counts', () => {
    const result = runSqliteOperation({ op: 'list', path: usersDb }, engines);
    expect(result).toEqual({ kind: 'list', tables: [{ name: 'users', rowCount: 3 }] });
  });

  run('reads the schema and the rows of a table', () => {
    const result = runSqliteOperation(
      { op: 'table', path: usersDb, table: 'users', limit: 20, offset: 0 },
      engines,
    );
    expect(result.kind).toBe('table');
    if (result.kind !== 'table') return;
    expect(result.schema).toContain('CREATE TABLE users');
    expect(result.columns).toEqual(['id', 'name']);
    expect(result.rows).toHaveLength(3);
    expect(result.totalCount).toBe(3);
  });

  run('reads one row by its integer primary key', () => {
    const result = runSqliteOperation({ op: 'row', path: usersDb, table: 'users', key: '2' }, engines);
    expect(result).toEqual({ kind: 'row', columns: ['id', 'name'], row: ['2', 'bob'] });
  });

  run('runs a raw SELECT and reports that the rows were cut at the cap', () => {
    const result = runSqliteOperation({ op: 'query', path: usersDb, sql: 'SELECT id FROM users', maxRows: 2 }, engines);
    expect(result).toEqual({ kind: 'query', columns: ['id'], rows: [['1'], ['2']], truncated: true });
  });

  run('the SQL validator refuses a DELETE through runSqliteOperation, and the table keeps its rows', () => {
    expect(() =>
      runSqliteOperation({ op: 'query', path: usersDb, sql: 'DELETE FROM users', maxRows: 10 }, engines),
    ).toThrow();
    const after = runSqliteOperation({ op: 'list', path: usersDb }, engines);
    expect(after).toEqual({ kind: 'list', tables: [{ name: 'users', rowCount: 3 }] });
  });

  run('the connection itself is read-only: DELETE and INSERT through it throw, and query_only reads back as 1', () => {
    const db = openSqliteDatabase(usersDb, engines);
    try {
      expect(() => db.exec('DELETE FROM users')).toThrow();
      expect(() => db.exec("INSERT INTO users (name) VALUES ('dee')")).toThrow();
      expect(Number(db.prepare('PRAGMA query_only').get()?.query_only)).toBe(1);
    } finally {
      db.close();
    }
    const after = runSqliteOperation({ op: 'list', path: usersDb }, engines);
    expect(after).toEqual({ kind: 'list', tables: [{ name: 'users', rowCount: 3 }] });
  });
});

describe('sqlite engine choice', () => {
  const itWithoutNodeSqlite = isEngineAvailable('node:sqlite') ? it.skip : it;

  itWithoutNodeSqlite('reports both engines unavailable with the install advice when better-sqlite3 is forced to fail', () => {
    const saved = process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
    process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = '1';
    try {
      expect(() => runSqliteOperation({ op: 'list', path: usersDb })).toThrow(/npm rebuild better-sqlite3/);
    } finally {
      if (saved === undefined) delete process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
      else process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = saved;
    }
  });
});
