/**
 * openFtsDatabaseReadOnly (src/lib/fts-store.ts) on the engine of this process and, where Node 22+ has it, on node:sqlite:
 * the index bytes stay the same, no file or directory is created next to the index, and a write is refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { loadSqliteEngine } from '../../../scripts/lib/sqlite-engine.mjs';
import { openFtsDatabase, openFtsDatabaseReadOnly, type FtsDatabase } from '../fts-store.js';

const HOME_KEYS = ['HOME', 'USERPROFILE', 'OMC_HOME'] as const;
const BETTER_SQLITE3_FAILURE = 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE';
const savedEnv = new Map<string, string | undefined>(
  [...HOME_KEYS, BETTER_SQLITE3_FAILURE].map((key): [string, string | undefined] => [key, process.env[key]]),
);
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const NODE_MINOR = Number(process.versions.node.split('.')[1]);
const MUST_LOAD_NODE_SQLITE = NODE_MAJOR >= 22;
// Node releases before 22.12 ignore the `readOnly` option of node:sqlite; there only query_only refuses a write.
const NODE_SQLITE_HONORS_READ_ONLY = NODE_MAJOR > 22 || (NODE_MAJOR === 22 && NODE_MINOR >= 12);
const BETTER_SQLITE3_LOADS = loadSqliteEngine().engine === 'better-sqlite3';

let base = '';
let indexPath = '';
const opened: FtsDatabase[] = [];

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-fts-readonly-')));
  process.env.HOME = base;
  process.env.USERPROFILE = base;
  process.env.OMC_HOME = join(base, 'omc-home');
  indexPath = join(base, 'index.db');
});

afterEach(() => {
  for (const fts of opened.splice(0)) fts.close();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** A read-only handle, closed after the test so Windows can remove the directory. */
const openReadOnly = (path: string): FtsDatabase => {
  const fts = openFtsDatabaseReadOnly(path);
  opened.push(fts);
  return fts;
};

/** An index with one row, written and closed with the default engine. */
const createIndex = (path: string): void => {
  const fts = openFtsDatabase(path, 'DELETE');
  try {
    fts.db.exec('CREATE TABLE pages (title TEXT)');
    fts.db.prepare('INSERT INTO pages (title) VALUES (?)').run('kanapa');
  } finally {
    fts.close();
  }
};

describe('openFtsDatabaseReadOnly', () => {
  it('reads the rows of an existing index', () => {
    createIndex(indexPath);
    const fts = openReadOnly(indexPath);
    expect(fts.db.prepare('SELECT title FROM pages').all()).toEqual([{ title: 'kanapa' }]);
  });

  it('leaves the index bytes unchanged', () => {
    createIndex(indexPath);
    const before = readFileSync(indexPath);
    const fts = openReadOnly(indexPath);
    fts.db.prepare('SELECT title FROM pages').all();
    fts.close();
    expect(readFileSync(indexPath).equals(before)).toBe(true);
  });

  it('creates no file next to the index', () => {
    createIndex(indexPath);
    const before = readdirSync(base).sort();
    const fts = openReadOnly(indexPath);
    fts.db.prepare('SELECT title FROM pages').all();
    fts.close();
    expect(readdirSync(base).sort()).toEqual(before);
  });

  it('refuses a write and leaves the index bytes unchanged', () => {
    createIndex(indexPath);
    const before = readFileSync(indexPath);
    const fts = openReadOnly(indexPath);
    expect(() => fts.db.prepare('INSERT INTO pages (title) VALUES (?)').run('written')).toThrow();
    expect(() => fts.db.exec('CREATE TABLE other (title TEXT)')).toThrow();
    fts.close();
    expect(readFileSync(indexPath).equals(before)).toBe(true);
  });

  it('reads rows still held in the write-ahead log of a WAL index, and refuses a write', () => {
    const writer = openFtsDatabase(indexPath);
    try {
      writer.db.exec('CREATE TABLE pages (title TEXT)');
      writer.db.prepare('INSERT INTO pages (title) VALUES (?)').run('kanapa');
      const fts = openReadOnly(indexPath);
      expect(fts.db.prepare('SELECT title FROM pages').all()).toEqual([{ title: 'kanapa' }]);
      expect(() => fts.db.prepare('INSERT INTO pages (title) VALUES (?)').run('written')).toThrow();
      fts.close();
    } finally {
      writer.close();
    }
  });

  it('throws for a missing index and creates neither the file nor its directory', () => {
    const nested = join(base, 'nested');
    const before = readdirSync(base).sort();
    expect(() => openReadOnly(join(nested, 'missing.db'))).toThrow('the index file does not exist');
    expect(existsSync(nested)).toBe(false);
    expect(readdirSync(base).sort()).toEqual(before);
  });
});

describe.skipIf(!MUST_LOAD_NODE_SQLITE)('openFtsDatabaseReadOnly on node:sqlite', () => {
  it('refuses a write and reads the rows on the node:sqlite engine', () => {
    createIndex(indexPath);
    const before = readFileSync(indexPath);
    process.env[BETTER_SQLITE3_FAILURE] = '1';
    expect(loadSqliteEngine().engine).toBe('node:sqlite');
    const fts = openReadOnly(indexPath);
    expect(fts.db.prepare('SELECT title FROM pages').all()).toEqual([{ title: 'kanapa' }]);
    expect(() => fts.db.prepare('INSERT INTO pages (title) VALUES (?)').run('written')).toThrow();
    fts.close();
    expect(readFileSync(indexPath).equals(before)).toBe(true);
  });

  it('sets query_only on the read-only handle', () => {
    createIndex(indexPath);
    process.env[BETTER_SQLITE3_FAILURE] = '1';
    expect(loadSqliteEngine().engine).toBe('node:sqlite');
    const fts = openReadOnly(indexPath);
    expect(fts.db.pragma('query_only', { simple: true })).toBe(1);
  });
});

/** With query_only switched off, a read-only handle still refuses a write: the engine's read-only flag is what refuses it. */
const assertWriteRefusedWhenQueryOnlyIsOff = (path: string): void => {
  createIndex(path);
  const fts = openReadOnly(path);
  fts.db.exec('PRAGMA query_only = OFF');
  expect(() => fts.db.prepare('INSERT INTO pages (title) VALUES (?)').run('written')).toThrow();
};

describe.skipIf(!BETTER_SQLITE3_LOADS)('read-only handle on better-sqlite3', () => {
  it('refuses a write after PRAGMA query_only = OFF', () => {
    assertWriteRefusedWhenQueryOnlyIsOff(indexPath);
  });
});

describe.skipIf(!NODE_SQLITE_HONORS_READ_ONLY)('read-only handle on node:sqlite from Node 22.12', () => {
  it('refuses a write after PRAGMA query_only = OFF', () => {
    process.env[BETTER_SQLITE3_FAILURE] = '1';
    expect(loadSqliteEngine().engine).toBe('node:sqlite');
    assertWriteRefusedWhenQueryOnlyIsOff(indexPath);
  });
});

/** Closes a handle twice: the second close is a no-op, and the handle stays closed. */
const assertSecondCloseIsNoOp = (path: string): void => {
  const fts = openFtsDatabase(path, 'DELETE');
  fts.close();
  expect(() => fts.close()).not.toThrow();
  expect(() => fts.db.prepare('SELECT 1')).toThrow();
};

describe.skipIf(!BETTER_SQLITE3_LOADS)('closing twice on better-sqlite3', () => {
  it('ignores the second close of a handle', () => {
    assertSecondCloseIsNoOp(join(base, 'twice.db'));
  });
});

describe.skipIf(!MUST_LOAD_NODE_SQLITE)('closing twice on node:sqlite', () => {
  it('ignores the second close of a handle', () => {
    process.env[BETTER_SQLITE3_FAILURE] = '1';
    expect(loadSqliteEngine().engine).toBe('node:sqlite');
    assertSecondCloseIsNoOp(join(base, 'twice.db'));
  });

  it('closes the file on the second close when the first close threw', async () => {
    process.env[BETTER_SQLITE3_FAILURE] = '1';
    expect(loadSqliteEngine().engine).toBe('node:sqlite');
    // Opened before the spy: the engine probe closes its own in-memory handle through the same prototype method.
    const fts = openFtsDatabase(join(base, 'twice.db'), 'DELETE');
    opened.push(fts);
    const { DatabaseSync: Sync } = await import('node:sqlite');
    const realClose = Sync.prototype.close;
    let failures = 1;
    const spy = vi.spyOn(Sync.prototype, 'close').mockImplementation(function (this: DatabaseSync) {
      if (failures > 0) {
        failures -= 1;
        throw new Error('simulated close failure');
      }
      realClose.call(this);
    });
    try {
      expect(() => fts.close()).toThrow('simulated close failure');
      expect(() => fts.close()).not.toThrow();
      expect(() => fts.db.prepare('SELECT 1')).toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
