/**
 * Shared SQLite FTS5 store.
 *
 * Opens a database through an optional better-sqlite3 load (the native
 * binding may be missing in a plugin cache, see mode-state-io.ts) and checks
 * that the SQLite build has FTS5. Consumers own their schema and version; this
 * module only opens, probes and reports a clear error when FTS5 is unusable.
 */

import { createRequire } from 'module';
import { mkdirSync } from 'fs';
import { dirname } from 'path';

type Database = import('better-sqlite3').Database;
type DatabaseConstructor = new (path: string) => Database;

const require = createRequire(
  import.meta.url || (typeof __filename === 'string' ? __filename : process.cwd() + '/'),
);

const REMEDIATION = 'Run `npm rebuild better-sqlite3` in the OMC plugin directory, then restart Claude Code.';

/** Messages of a failed native load: the addon file is missing or built for another Node ABI. */
const NATIVE_BINDING_ERROR = /better[_-]sqlite3(?:\.node)?|bindings(?:\.js)?|MODULE_NOT_FOUND|NODE_MODULE_VERSION|did not self-register|Could not locate the bindings file/i;

/** The store cannot be used: the binding did not load or the build has no FTS5. */
export class FtsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FtsUnavailableError';
  }
}

let loadedConstructor: DatabaseConstructor | null = null;
let loadErrorDetail: string | null = null;

function databaseConstructor(): DatabaseConstructor {
  if (process.env.NODE_ENV === 'test' && process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE === '1') {
    throw new FtsUnavailableError(`better-sqlite3 native binding is unavailable (simulated). ${REMEDIATION}`);
  }
  if (loadedConstructor) return loadedConstructor;
  if (loadErrorDetail === null) {
    try {
      const loaded = require('better-sqlite3') as unknown;
      const candidate = typeof loaded === 'function'
        ? loaded
        : loaded && typeof loaded === 'object' && 'default' in loaded
          ? loaded.default
          : null;
      if (typeof candidate !== 'function') throw new Error('better-sqlite3 did not export a Database constructor');
      loadedConstructor = candidate as DatabaseConstructor;
      return loadedConstructor;
    } catch (error) {
      loadErrorDetail = error instanceof Error ? error.message.split(/\r?\n/, 1)[0] : String(error);
    }
  }
  throw new FtsUnavailableError(
    `better-sqlite3 native binding is unavailable (${loadErrorDetail}). ${REMEDIATION}`,
  );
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
export function openFtsDatabase(path: string, journalMode: 'WAL' | 'DELETE' = 'WAL'): FtsDatabase {
  const Database = databaseConstructor();
  mkdirSync(dirname(path), { recursive: true });
  let db: Database;
  try {
    // better-sqlite3 loads its native addon in the constructor, so a missing binding surfaces here.
    db = new Database(path);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!NATIVE_BINDING_ERROR.test(message)) throw error;
    throw new FtsUnavailableError(
      `better-sqlite3 native binding is unavailable (${message.split(/\r?\n/, 1)[0]}). ${REMEDIATION}`,
    );
  }
  try {
    db.pragma(`journal_mode = ${journalMode}`);
    if (!hasFts5(db)) {
      throw new FtsUnavailableError(`the SQLite build has no FTS5 (ENABLE_FTS5 is off). ${REMEDIATION}`);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return { db, close: () => db.close() };
}

function hasFts5(db: Database): boolean {
  // The test seam replaces the compile-option probe with a constant 0, which is what a binding without FTS5 reports.
  const probe = process.env.NODE_ENV === 'test' && process.env.OMC_TEST_SQLITE_NO_FTS5 === '1'
    ? 'SELECT 0 AS enabled'
    : "SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled";
  const row = db.prepare(probe).get() as { enabled: number } | undefined;
  return row?.enabled === 1;
}
