/**
 * The SQLite engine of the stores (scripts/lib/sqlite-engine.mjs): better-sqlite3 first, node:sqlite when the better-sqlite3
 * binding does not load and Node has the module. Each engine case runs in a child process, so the engine is chosen by the
 * environment of that process (the test seams are read when the engine loads). The node:sqlite cases are skipped where Node
 * has no node:sqlite (Node 20 and the Node 22 releases before the module was built in).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sqliteErrorCode } from '../../scripts/lib/sqlite-engine.mjs';
import { ROOT } from './helpers/omc-doctor-cache-fixture.js';

const ENGINE_URL = pathToFileURL(fileURLToPath(new URL('../../scripts/lib/sqlite-engine.mjs', import.meta.url))).href;
const FTS_URL = pathToFileURL(fileURLToPath(new URL('../../scripts/lib/fts-store.mjs', import.meta.url))).href;
const DOCTOR = join(ROOT, 'scripts', 'omc-doctor.mjs');
const BETTER_SQLITE3_FAILS = 'simulated native binding load failure';

function hasNodeSqlite(): boolean {
  try {
    createRequire(import.meta.url)('node:sqlite');
    return true;
  } catch {
    return false;
  }
}

const nodeSqliteTest = hasNodeSqlite() ? it : it.skip;

let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'omc-sqlite-engine-'));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

// Runs `script` as an ES module in a child process with the test seams in `env`. The script prints one JSON line last.
function child<T>(script: string, env: Record<string, string>): T {
  const file = join(base, `case-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(file, script);
  const result = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', ENGINE_URL, FTS_URL, ...env },
    timeout: 60_000,
  });
  if (result.status !== 0) throw new Error(`child exited ${result.status}: ${result.stderr}`);
  return JSON.parse(result.stdout.trim().split('\n').pop() ?? 'null') as T;
}

const ENGINE_SCRIPT = `
  const { loadSqliteEngine } = await import(process.env.ENGINE_URL);
  const { engine, reason } = loadSqliteEngine();
  console.log(JSON.stringify({ engine, reason }));
`;

describe('sqlite engine: which engine the stores use', () => {
  it('uses better-sqlite3 when its binding loads', () => {
    expect(child(ENGINE_SCRIPT, {})).toEqual({ engine: 'better-sqlite3', reason: null });
  });

  it('is off, with the better-sqlite3 reason, when neither engine loads', () => {
    const out = child<{ engine: string | null; reason: string }>(ENGINE_SCRIPT, {
      OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1',
      OMC_TEST_NODE_SQLITE_LOAD_FAILURE: '1',
    });
    expect(out.engine).toBeNull();
    expect(out.reason).toBe(
      `better-sqlite3 native binding is unavailable (${BETTER_SQLITE3_FAILS}). Run \`npm rebuild better-sqlite3\` in the OMC plugin directory, then restart Claude Code.`,
    );
  });

  it('is off, with the FTS5 reason, when no engine has FTS5', () => {
    const out = child<{ engine: string | null; reason: string }>(ENGINE_SCRIPT, { OMC_TEST_SQLITE_NO_FTS5: '1' });
    expect(out.engine).toBeNull();
    expect(out.reason).toContain('built without FTS5 (ENABLE_FTS5)');
    expect(out.reason).toContain('npm rebuild better-sqlite3');
  });

  nodeSqliteTest('falls back to node:sqlite, and says why better-sqlite3 is not used', () => {
    const out = child<{ engine: string; reason: string }>(ENGINE_SCRIPT, { OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1' });
    expect(out.engine).toBe('node:sqlite');
    expect(out.reason).toContain(BETTER_SQLITE3_FAILS);
  });

  it.each([
    [{ code: 'SQLITE_CORRUPT' }, 'SQLITE_CORRUPT'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 26 }, 'SQLITE_NOTADB'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 517 }, 'SQLITE_BUSY'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 6 }, 'SQLITE_LOCKED'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 8 }, 'SQLITE_READONLY'],
    [{ code: 'ERR_SQLITE_ERROR', errcode: 14 }, 'SQLITE_CANTOPEN'],
    [{ code: 'ERR_SQLITE_ERROR', message: 'database disk image is malformed' }, 'SQLITE_CORRUPT'],
    [new Error('no such table: x'), ''],
  ])('names the SQLite code of %j as %s', (error, code) => {
    expect(sqliteErrorCode(error)).toBe(code);
  });
});

describe('sqlite engine: the doctor line', () => {
  it('names the plugin directory for the npm rebuild when no engine has FTS5', () => {
    const result = spawnSync(process.execPath, [DOCTOR, 'sqlite'], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1', OMC_TEST_NODE_SQLITE_LOAD_FAILURE: '1' },
      timeout: 60_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('sqlite: no engine has FTS5, so the full-text and code indexes are off');
    expect(result.stdout).toContain(`To rebuild better-sqlite3, run "npm rebuild better-sqlite3" in "${ROOT}"`);
  });
});

// The store round trip on node:sqlite: FTS5 with the porter and trigram tables, rows, fetch, and a damaged file.
const STORE_SCRIPT = `
  import { writeFileSync, readdirSync } from 'node:fs';
  import { join } from 'node:path';
  const { add, closeStore, fetch, getRow, neighbors, openStore, search, upsert, ftsStoreUnavailableReason } = await import(process.env.FTS_URL);
  const { loadSqliteEngine } = await import(process.env.ENGINE_URL);
  const stateRoot = process.env.STATE_ROOT;
  const store = openStore('engine', { stateRoot, retentionDays: 7 });
  const added = add(store, { sourceKey: 'tool:1', kind: 'tool:Bash', text: 'alpha beta\\nthe gamma rebuild notice\\nomega' });
  const word = search(store, 'rebuild', { limit: 3 });
  const part = search(store, 'ebui', { limit: 3 });
  const piece = fetch(store, added.sha, { pattern: 'gamma' });
  upsert(store, 'mem', 'notes.md', [
    { key: 'r1', pos: 1, text: 'first row', created: 1000 },
    { key: 'r2', pos: 2, text: 'second row', created: 1001 },
  ]);
  const row = getRow(store, 'r2');
  const around = neighbors(store, 'r2', { before: 1 }).map((entry) => entry.key);
  closeStore(store);
  const file = join(stateRoot, 'state', 'fts', 'engine.db');
  writeFileSync(file, 'this is not a database, it is garbage text'.repeat(64));
  const reopened = openStore('engine', { stateRoot, retentionDays: 7 });
  const afterDamage = search(reopened, 'rebuild', { limit: 3 });
  closeStore(reopened);
  const moved = readdirSync(join(stateRoot, 'state', 'fts')).filter((name) => name.includes('.corrupt-')).length;
  console.log(JSON.stringify({
    engine: loadSqliteEngine().engine,
    reason: ftsStoreUnavailableReason(),
    added: added.added,
    word: word.map((hit) => hit.sha),
    part: part.map((hit) => hit.sha),
    sha: added.sha,
    piece: piece.text,
    rowText: row.text,
    around,
    afterDamage: afterDamage.length,
    moved,
  }));
`;

nodeSqliteTest('the store works on node:sqlite: FTS5 and trigram search, rows, fetch, and a damaged file moved aside', () => {
  const stateRoot = mkdtempSync(join(base, 'store-'));
  const out = child<{
    engine: string; reason: string | null; added: boolean; word: string[]; part: string[]; sha: string;
    piece: string; rowText: string; around: string[]; afterDamage: number; moved: number;
  }>(STORE_SCRIPT, { OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE: '1', STATE_ROOT: stateRoot });
  expect(out.engine).toBe('node:sqlite');
  expect(out.reason).toBeNull();
  expect(out.added).toBe(true);
  expect(out.word).toEqual([out.sha]);
  // "ebui" is part of "rebuild": only the trigram table finds it.
  expect(out.part).toEqual([out.sha]);
  expect(out.piece).toContain('2: the gamma rebuild notice');
  expect(out.rowText).toBe('second row');
  expect(out.around).toEqual(['r1', 'r2']);
  expect(out.afterDamage).toBe(0);
  expect(out.moved).toBeGreaterThan(0);
});
