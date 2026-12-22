import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isEngineAvailable, openSqliteDatabase, runSqliteOperation, SQLITE_ENGINES, type SqliteEngine } from '../worker/sqlite-task.js';

// node:sqlite is skipped where it does not load (Node before 22.16 has no StatementSync.columns()). better-sqlite3 is a
// dependency: it must load, so it never skips.
const engineTest = (engine: SqliteEngine) => (engine === 'node:sqlite' && !isEngineAvailable(engine) ? it.skip : it);

let dir: string;
let usersDb: string;
let wideDb: string;

/** Creates a database file in the test directory with `setup`, and returns its path. */
function fixture(name: string, setup: (db: Database.Database) => void): string {
  const path = join(dir, name);
  const db = new Database(path);
  try {
    setup(db);
  } finally {
    db.close();
  }
  return path;
}

function withEnv(name: string, value: string, run: () => void): void {
  const saved = process.env[name];
  process.env[name] = value;
  try {
    run();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-sqlite-task-'));
  usersDb = join(dir, 'users.db');
  const db = new Database(usersDb);
  db.exec(
    'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); ' +
      "INSERT INTO users (name) VALUES ('ann'), ('bob'), ('cy');",
  );
  db.close();

  wideDb = join(dir, 'wide.db');
  const wide = new Database(wideDb);
  wide.exec(
    'CREATE TABLE wide (id INTEGER PRIMARY KEY, v INTEGER, label TEXT); ' +
      "INSERT INTO wide VALUES (1, 9007199254740993, 'near'), (9007199254740993, 9007199254740995, 'far');",
  );
  wide.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe.each(SQLITE_ENGINES)('sqlite task edge cases on %s', (engine) => {
  const run = engineTest(engine);
  const engines = [engine];

  run('refuses a query whose result has two columns with one name, instead of showing one value twice', () => {
    expect(() =>
      runSqliteOperation({ op: 'query', path: usersDb, sql: 'SELECT id, id FROM users', maxRows: 10 }, engines),
    ).toThrow(/two columns named 'id'/);
  });

  run('keeps generated columns in a table read, and can order by them', () => {
    const path = join(dir, `generated-${engine}.db`);
    const db = new Database(path);
    db.exec(
      'CREATE TABLE gen (a INTEGER, b INTEGER, c INTEGER GENERATED ALWAYS AS (a + b) VIRTUAL); ' +
        'INSERT INTO gen (a, b) VALUES (1, 2);',
    );
    db.close();
    const result = runSqliteOperation(
      { op: 'table', path, table: 'gen', order: 'c', limit: 20, offset: 0 },
      engines,
    );
    expect(result).toMatchObject({ kind: 'table', columns: ['a', 'b', 'c'], rows: [['1', '2', '3']] });
  });

  run('finds an integer key in a column with no declared type', () => {
    const path = join(dir, `untyped-${engine}.db`);
    const db = new Database(path);
    db.exec("CREATE TABLE t (id PRIMARY KEY, v); INSERT INTO t VALUES (2, 'two');");
    db.close();
    expect(runSqliteOperation({ op: 'row', path, table: 't', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: ['2', 'two'],
    });
  });

  run('finds a text key in an INT primary key column of a non-STRICT table', () => {
    const path = fixture(`int-pk-${engine}.db`, (db) => {
      db.exec("CREATE TABLE t (id INT PRIMARY KEY, v TEXT); INSERT INTO t VALUES ('abc', 'text key'), (2, 'two');");
    });
    expect(runSqliteOperation({ op: 'row', path, table: 't', key: 'abc' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: ['abc', 'text key'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 't', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: ['2', 'two'],
    });
  });

  run('finds a digit-only text key outside the 64-bit range in a column with no declared type', () => {
    const big = '123456789012345678901234567890';
    const path = fixture(`bigkey-${engine}.db`, (db) => {
      db.exec('CREATE TABLE t (id PRIMARY KEY, v TEXT);');
      db.prepare('INSERT INTO t VALUES (?, ?)').run(big, 'big');
    });
    expect(runSqliteOperation({ op: 'row', path, table: 't', key: big }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: [big, 'big'],
    });
  });

  run('reads a table without a primary key by its ROWID even when a column is named rowid', () => {
    const path = fixture(`rowid-shadow-${engine}.db`, (db) => {
      db.exec(
        "CREATE TABLE t (rowid INTEGER, value TEXT); INSERT INTO t (rowid, value) VALUES (2, 'first'), (1, 'second');",
      );
    });
    expect(runSqliteOperation({ op: 'row', path, table: 't', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['rowid', 'value'],
      row: ['1', 'second'],
    });
  });

  run('lists a table whose row count fails as a null count, and keeps the other tables', () => {
    // A virtual table whose module is missing stays in sqlite_master, and SELECT COUNT(*) on it fails.
    const path = fixture(`ghost-${engine}.db`, (db) => {
      db.exec('CREATE TABLE ok (id INTEGER PRIMARY KEY); INSERT INTO ok VALUES (1), (2);');
      // better-sqlite3 runs in defensive mode, which refuses writes to sqlite_master; unsafe mode allows this fixture.
      db.unsafeMode(true);
      db.pragma('writable_schema = ON');
      db.exec(
        "INSERT INTO sqlite_master (type, name, tbl_name, rootpage, sql) VALUES ('table', 'ghost', 'ghost', 0, 'CREATE VIRTUAL TABLE ghost USING nosuchmodule(x)')",
      );
      db.pragma('writable_schema = OFF');
    });
    expect(runSqliteOperation({ op: 'list', path }, engines)).toEqual({
      kind: 'list',
      tables: [
        { name: 'ghost', rowCount: null },
        { name: 'ok', rowCount: 2 },
      ],
    });
  });

  run('shows long text cut to 200 characters, and a BLOB as its size', () => {
    const path = fixture(`values-${engine}.db`, (db) => {
      db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, data BLOB, body TEXT);');
      db.prepare('INSERT INTO blobs (id, data, body) VALUES (1, ?, ?)').run(Buffer.from([1, 2, 3]), 'y'.repeat(250));
    });
    expect(runSqliteOperation({ op: 'query', path, sql: 'SELECT body, data FROM blobs', maxRows: 10 }, engines)).toEqual({
      kind: 'query',
      columns: ['body', 'data'],
      rows: [['y'.repeat(200) + '…', '<BLOB 3 bytes>']],
      truncated: false,
    });
  });

  run('filters, orders and pages a table read, and counts the filtered rows', () => {
    const filtered = runSqliteOperation(
      { op: 'table', path: usersDb, table: 'users', where: "name <> 'bob'", order: 'name:desc', limit: 1, offset: 0 },
      engines,
    );
    expect(filtered).toMatchObject({ kind: 'table', columns: ['id', 'name'], rows: [['3', 'cy']], totalCount: 2 });
    const paged = runSqliteOperation({ op: 'table', path: usersDb, table: 'users', order: 'id', limit: 20, offset: 2 }, engines);
    expect(paged).toMatchObject({ kind: 'table', rows: [['3', 'cy']], totalCount: 3 });
  });

  run('refuses an order column that the table does not have', () => {
    expect(() =>
      runSqliteOperation({ op: 'table', path: usersDb, table: 'users', order: 'nope', limit: 20, offset: 0 }, engines),
    ).toThrow(/order column 'nope' not found/);
  });

  run('reports a table that does not exist, and returns null for a key with no row', () => {
    expect(() => runSqliteOperation({ op: 'table', path: usersDb, table: 'nope', limit: 20, offset: 0 }, engines)).toThrow(
      /table 'nope' not found/,
    );
    expect(runSqliteOperation({ op: 'row', path: usersDb, table: 'users', key: '99' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'name'],
      row: null,
    });
  });

  run('refuses a row lookup on a composite primary key', () => {
    const path = fixture(`pk2-${engine}.db`, (db) => {
      db.exec('CREATE TABLE pk2 (a INTEGER, b INTEGER, PRIMARY KEY (a, b)); INSERT INTO pk2 VALUES (1, 2);');
    });
    expect(() => runSqliteOperation({ op: 'row', path, table: 'pk2', key: '1' }, engines)).toThrow(
      /composite primary key/,
    );
  });

  run('reads a row of a table with no primary key by its rowid', () => {
    const path = fixture(`nopk-${engine}.db`, (db) => {
      db.exec("CREATE TABLE nopk (v TEXT); INSERT INTO nopk VALUES ('x'), ('y');");
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'nopk', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['v'],
      row: ['y'],
    });
  });

  run('reads a row by the hidden rowid when declared columns shadow rowid names', () => {
    const path = fixture(`shadowed-rowid-${engine}.db`, (db) => {
      db.exec(
        "CREATE TABLE shadowed (rowid TEXT, v TEXT); INSERT INTO shadowed VALUES ('one', 'x'), ('two', 'y'); " +
          "CREATE TABLE shadowed2 (rowid TEXT, _rowid_ TEXT, v TEXT); INSERT INTO shadowed2 VALUES ('a', 'b', 'x'), ('c', 'd', 'y'); " +
          "CREATE TABLE allshadowed (rowid TEXT, _rowid_ TEXT, oid TEXT, v TEXT); INSERT INTO allshadowed VALUES ('a', 'b', 'c', 'x');",
      );
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'shadowed', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['rowid', 'v'],
      row: ['two', 'y'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'shadowed2', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['rowid', '_rowid_', 'v'],
      row: ['c', 'd', 'y'],
    });
    expect(() => runSqliteOperation({ op: 'row', path, table: 'allshadowed', key: '1' }, engines)).toThrow(
      /columns named 'rowid', '_rowid_' and 'oid'/,
    );
  });

  run('finds an integer key in a STRICT ANY primary key before the text fallback', () => {
    const path = fixture(`strict-any-${engine}.db`, (db) => {
      db.exec(
        "CREATE TABLE anykey (id ANY PRIMARY KEY, v TEXT) STRICT; INSERT INTO anykey VALUES (2, 'int two'), ('2', 'text two'); " +
          "CREATE TABLE anytext (id ANY PRIMARY KEY, v TEXT) STRICT; INSERT INTO anytext VALUES ('2', 'text two');",
      );
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'anykey', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: ['2', 'int two'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'anytext', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['id', 'v'],
      row: ['2', 'text two'],
    });
  });

  run('falls back to the text key when the integer is outside SQLites 64-bit range', () => {
    const path = fixture(`int64-key-${engine}.db`, (db) => {
      db.exec(
        "CREATE TABLE bigany (id ANY PRIMARY KEY, v TEXT) STRICT; INSERT INTO bigany VALUES ('9223372036854775808', 'beyond'); " +
          "CREATE TABLE biguntyped (id PRIMARY KEY, v); INSERT INTO biguntyped VALUES ('9223372036854775808', 'beyond');",
      );
    });
    for (const table of ['bigany', 'biguntyped']) {
      expect(runSqliteOperation({ op: 'row', path, table, key: '9223372036854775808' }, engines)).toEqual({
        kind: 'row',
        columns: ['id', 'v'],
        row: ['9223372036854775808', 'beyond'],
      });
    }
  });

  run('lets SQLite affinity convert a key instead of coercing it in JavaScript', () => {
    const path = fixture(`affinity-${engine}.db`, (db) => {
      db.exec(
        'CREATE TABLE reals (k REAL PRIMARY KEY, v TEXT); ' +
          "INSERT INTO reals VALUES (16, 'number sixteen'), ('0x10', 'text hex'); " +
          'CREATE TABLE ints (k INT PRIMARY KEY, v TEXT); ' +
          "INSERT INTO ints VALUES (2, 'number two'), ('abc', 'text abc');",
      );
    });
    // Number('0x10') is 16, but SQLite keeps the text '0x10', so a numeric binding would return the wrong row.
    expect(runSqliteOperation({ op: 'row', path, table: 'reals', key: '0x10' }, engines)).toEqual({
      kind: 'row',
      columns: ['k', 'v'],
      row: ['0x10', 'text hex'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'reals', key: '16' }, engines)).toEqual({
      kind: 'row',
      columns: ['k', 'v'],
      row: ['16', 'number sixteen'],
    });
    // An INT column can hold a text key, and an integer-only conversion would refuse to look it up.
    expect(runSqliteOperation({ op: 'row', path, table: 'ints', key: 'abc' }, engines)).toEqual({
      kind: 'row',
      columns: ['k', 'v'],
      row: ['abc', 'text abc'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'ints', key: '2' }, engines)).toEqual({
      kind: 'row',
      columns: ['k', 'v'],
      row: ['2', 'number two'],
    });
  });

  run('reads a WITHOUT ROWID table by its text primary key, and returns null for a missing key', () => {
    const path = fixture(`wr-${engine}.db`, (db) => {
      db.exec("CREATE TABLE wr (code TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID; INSERT INTO wr VALUES ('A1', 'alpha');");
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'wr', key: 'A1' }, engines)).toEqual({
      kind: 'row',
      columns: ['code', 'v'],
      row: ['A1', 'alpha'],
    });
    expect(runSqliteOperation({ op: 'row', path, table: 'wr', key: 'ZZ' }, engines)).toEqual({
      kind: 'row',
      columns: ['code', 'v'],
      row: null,
    });
  });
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

  run('stops a raw SELECT at its result-byte budget instead of retaining every large value', () => {
    const path = fixture(`bytes-${engine}.db`, (db) => {
      db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, data BLOB);');
      const insert = db.prepare('INSERT INTO big (data) VALUES (?)');
      const blob = Buffer.alloc(512 * 1024, 7);
      for (let index = 0; index < 6; index += 1) insert.run(blob);
    });
    const result = runSqliteOperation({ op: 'query', path, sql: 'SELECT data FROM big', maxRows: 100 }, engines);
    expect(result).toMatchObject({ kind: 'query', columns: ['data'], truncated: true });
    if (result.kind !== 'query') return;
    expect(result.rows.length).toBeLessThan(6);
    expect(result.rows[0]).toEqual(['<BLOB 524288 bytes>']);
  });

  run('stops a table read at its result-byte budget instead of retaining every large value', () => {
    const path = fixture(`table-bytes-${engine}.db`, (db) => {
      db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, data BLOB);');
      const insert = db.prepare('INSERT INTO big (data) VALUES (?)');
      const blob = Buffer.alloc(512 * 1024, 7);
      for (let index = 0; index < 6; index += 1) insert.run(blob);
    });
    const result = runSqliteOperation({ op: 'table', path, table: 'big', limit: 100, offset: 0 }, engines);
    expect(result).toMatchObject({ kind: 'table', columns: ['id', 'data'], totalCount: 6 });
    if (result.kind !== 'table') return;
    expect(result.rows.length).toBeLessThan(6);
    expect(result.rows[0][1]).toBe('<BLOB 524288 bytes>');
  });

  run('reads integers above 2^53 exactly in table, row and query mode', () => {
    const table = runSqliteOperation({ op: 'table', path: wideDb, table: 'wide', limit: 20, offset: 0 }, engines);
    expect(table).toMatchObject({
      kind: 'table',
      rows: [
        ['1', '9007199254740993', 'near'],
        ['9007199254740993', '9007199254740995', 'far'],
      ],
    });
    const row = runSqliteOperation({ op: 'row', path: wideDb, table: 'wide', key: '9007199254740993' }, engines);
    expect(row).toEqual({ kind: 'row', columns: ['id', 'v', 'label'], row: ['9007199254740993', '9007199254740995', 'far'] });
    const query = runSqliteOperation({ op: 'query', path: wideDb, sql: 'SELECT v FROM wide WHERE id = 1', maxRows: 10 }, engines);
    expect(query).toEqual({ kind: 'query', columns: ['v'], rows: [['9007199254740993']], truncated: false });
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
      // With query_only off, only the read-only open flag refuses the write.
      db.exec('PRAGMA query_only = OFF');
      expect(() => db.exec("INSERT INTO users (name) VALUES ('eve')")).toThrow();
    } finally {
      db.close();
    }
    const after = runSqliteOperation({ op: 'list', path: usersDb }, engines);
    expect(after).toEqual({ kind: 'list', tables: [{ name: 'users', rowCount: 3 }] });
  });
});

describe('sqlite engine choice', () => {
  it('reports both engines unavailable with the install advice on every Node, with both engines forced to fail', () => {
    withEnv('OMC_TEST_NODE_SQLITE_LOAD_FAILURE', '1', () => {
      withEnv('OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE', '1', () => {
        expect(() => runSqliteOperation({ op: 'list', path: usersDb })).toThrow(
          /No SQLite engine.*Run `npm rebuild better-sqlite3` or use Node 22\.16 or later\./,
        );
      });
    });
  });

  it('reads with the next engine when the first one does not load', () => {
    withEnv('OMC_TEST_NODE_SQLITE_LOAD_FAILURE', '1', () => {
      expect(runSqliteOperation({ op: 'list', path: usersDb }, ['node:sqlite', 'better-sqlite3'])).toEqual({
        kind: 'list',
        tables: [{ name: 'users', rowCount: 3 }],
      });
    });
  });

  it('stops at a file that cannot be opened, and does not try the next engine', () => {
    withEnv('OMC_TEST_NODE_SQLITE_LOAD_FAILURE', '1', () => {
      let message = '';
      try {
        openSqliteDatabase(join(dir, 'missing', 'none.db'), ['better-sqlite3', 'node:sqlite']);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).not.toBe('');
      expect(message).not.toMatch(/No SQLite engine/);
    });
  });
});
