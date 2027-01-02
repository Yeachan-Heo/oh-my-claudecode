/**
 * The SQLite engine of the OMC stores: the FTS5 store (fts-store.mjs), the code index and the semantic index.
 * better-sqlite3 is tried first. node:sqlite, built into Node 22.13 and later, takes over when the better-sqlite3 binding does
 * not load or its build has no FTS5: a plugin install runs no build step, so the binding can be missing.
 * Both engines open through one Database shape (prepare, exec, pragma, transaction, close), so a store does not know which
 * one it runs on. The engine is probed once per process, except while a test switch forces a failure (see loadSqliteEngine).
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const REBUILD = 'Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.';
const DETAIL_CHARS = 240;
// One FTS5 table with the trigram tokenizer (the store's substring index) and one with porter (its word index), in memory.
const FTS5_PROBE = "CREATE VIRTUAL TABLE omc_probe_trigram USING fts5(text, tokenize = 'trigram');"
  + " CREATE VIRTUAL TABLE omc_probe_porter USING fts5(text, tokenize = 'porter unicode61');";
const PRIMARY_CODES = new Map([
  [5, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'], [8, 'SQLITE_READONLY'], [11, 'SQLITE_CORRUPT'], [14, 'SQLITE_CANTOPEN'], [26, 'SQLITE_NOTADB'],
]);
const MESSAGE_CODES = [
  [/database disk image is malformed/, 'SQLITE_CORRUPT'],
  [/file is not a database/, 'SQLITE_NOTADB'],
  [/database (table )?is locked/, 'SQLITE_BUSY'],
];

// Keyed by whether the FTS5 probe runs: the semantic index does not use FTS5, so it does not pay for the probe.
const loadedByRequirement = new Map();

// Test switches that force a failure. While one is on, the engine is probed afresh and the answer is neither read from nor
// written to loadedByRequirement, so a forced answer cannot leak into a later load in the same process.
const TEST_SWITCHES = ['OMC_TEST_SQLITE_NO_FTS5', 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE', 'OMC_TEST_NODE_SQLITE_LOAD_FAILURE'];

/**
 * The engine of this process: `Database` is the constructor (`new Database(path, { readonly })`), or null; `engine` names it
 * ('better-sqlite3' or 'node:sqlite'), or is null; `reason` is the text for the user when better-sqlite3 does not work (a
 * missing binding or a build without FTS5), otherwise null. When `Database` is null, `reason` says why the stores are off.
 * With `requireFts5: false` (the semantic index) the FTS5 probe is skipped, so a better-sqlite3 build without FTS5 is accepted.
 */
export function loadSqliteEngine({ requireFts5 = true } = {}) {
  const forced = process.env.NODE_ENV === 'test' && TEST_SWITCHES.some((name) => process.env[name] === '1');
  const key = requireFts5 ? 'fts5' : 'plain';
  if (!forced && loadedByRequirement.has(key)) return loadedByRequirement.get(key);
  const result = probeEngine(requireFts5);
  if (!forced) loadedByRequirement.set(key, result);
  return result;
}

function probeEngine(requireFts5) {
  let reason = null;
  for (const [engine, constructorOf] of [['better-sqlite3', betterSqlite3Constructor], ['node:sqlite', nodeSqliteConstructor]]) {
    let problem;
    try {
      const Database = constructorOf();
      problem = requireFts5 ? ftsProblem(Database, engine) : null;
      if (problem === null) return { Database, engine, reason };
    } catch (error) {
      problem = engine === 'better-sqlite3' ? bindingProblem(error) : `node:sqlite is unavailable (${firstLine(error)})`;
    }
    // better-sqlite3 is the first attempt, so its problem is the one to report; node:sqlite only ever falls back.
    if (engine === 'better-sqlite3') reason = problem;
  }
  return { Database: null, engine: null, reason };
}

/**
 * The SQLite error code of an error, or ''. better-sqlite3 names it, and that name is returned as it is (`SQLITE_BUSY_SNAPSHOT` too).
 * node:sqlite reports the primary result code and the text instead: the code maps to one of the PRIMARY_CODES (`SQLITE_BUSY`,
 * `SQLITE_LOCKED`, `SQLITE_READONLY`, `SQLITE_CORRUPT`, `SQLITE_CANTOPEN`, `SQLITE_NOTADB`), and the text to one of MESSAGE_CODES.
 */
export function sqliteErrorCode(error) {
  const code = String(error?.code ?? '');
  if (code.startsWith('SQLITE_')) return code;
  const primary = Number.isInteger(error?.errcode) ? error.errcode & 0xff : null;
  if (PRIMARY_CODES.has(primary)) return PRIMARY_CODES.get(primary);
  const message = String(error?.message ?? '');
  return MESSAGE_CODES.find(([pattern]) => pattern.test(message))?.[1] ?? '';
}

function firstLine(error) {
  return (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim().slice(0, DETAIL_CHARS);
}

function bindingProblem(error) {
  return `better-sqlite3 native binding is unavailable (${firstLine(error)}). ${REBUILD}`;
}

// Null when the engine has FTS5 with both tokenizers; otherwise the text for the user.
function ftsProblem(Database, engine) {
  const missing = `SQLite in ${engine} is built without FTS5 (ENABLE_FTS5). ${REBUILD}`;
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_SQLITE_NO_FTS5 === '1') return missing;
  let db = null;
  try {
    db = new Database(':memory:');
    db.exec(FTS5_PROBE);
    return null;
  } catch {
    return missing;
  } finally {
    db?.close();
  }
}

function betterSqlite3Constructor() {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
    throw new Error('simulated native binding load failure');
  }
  const loadedModule = require('better-sqlite3');
  const Database = typeof loadedModule === 'function' ? loadedModule : loadedModule?.default;
  if (typeof Database !== 'function') throw new Error('better-sqlite3 did not export a Database constructor');
  return Database;
}

function nodeSqliteConstructor() {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_NODE_SQLITE_LOAD_FAILURE === '1') {
    throw new Error('simulated node:sqlite load failure');
  }
  const { DatabaseSync } = require('node:sqlite');
  // `readonly` is better-sqlite3's option name; node:sqlite calls it `readOnly`. From Node 22.12 the option opens the file read-only
  // at the engine level; older node:sqlite releases ignore it, so a read-only handle also sets query_only below, on every version.
  return function openNodeSqlite(file, { readonly = false } = {}) {
    const raw = new DatabaseSync(file, { readOnly: readonly });
    // better-sqlite3 waits up to 5 s for a lock by default; node:sqlite does not, so the same wait is set before any other pragma.
    raw.exec('PRAGMA busy_timeout = 5000');
    if (readonly) raw.exec('PRAGMA query_only = ON');
    return new NodeSqliteDatabase(raw);
  };
}

// The better-sqlite3 surface the stores use, over node:sqlite. Transactions nest as savepoints, as they do in better-sqlite3.
class NodeSqliteDatabase {
  #raw;
  #closed = false;
  #depth = 0;

  constructor(raw) {
    this.#raw = raw;
  }

  prepare(sql) {
    return this.#raw.prepare(sql);
  }

  exec(sql) {
    this.#raw.exec(sql);
  }

  pragma(source, { simple = false } = {}) {
    const rows = this.#raw.prepare(`PRAGMA ${source}`).all();
    if (!simple) return rows;
    return rows.length === 0 ? undefined : Object.values(rows[0])[0];
  }

  transaction(fn) {
    const wrap = (begin) => (...args) => this.#transaction(begin, fn, args);
    return Object.assign(wrap('BEGIN'), {
      deferred: wrap('BEGIN DEFERRED'),
      immediate: wrap('BEGIN IMMEDIATE'),
      exclusive: wrap('BEGIN EXCLUSIVE'),
    });
  }

  // As better-sqlite3 does: closing a closed database is a no-op. node:sqlite throws on the second close. The flag is set only
  // after node:sqlite has closed the file, so a close that threw is retried by the next call.
  close() {
    if (this.#closed) return;
    this.#raw.close();
    this.#closed = true;
  }

  #transaction(begin, fn, args) {
    const nested = this.#depth > 0;
    const savepoint = `omc_sp_${this.#depth}`;
    this.#raw.exec(nested ? `SAVEPOINT ${savepoint}` : begin);
    this.#depth += 1;
    try {
      const result = fn(...args);
      this.#raw.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      try {
        this.#raw.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      } catch {
        // SQLite has already ended the transaction (it rolls back on some errors); the original error is the one to report.
      }
      throw error;
    } finally {
      this.#depth -= 1;
    }
  }
}
