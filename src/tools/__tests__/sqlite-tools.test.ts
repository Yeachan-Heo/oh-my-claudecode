import Database from 'better-sqlite3';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildOptInTools } from '../opt-in-tools.js';
import { isEngineAvailable, SQLITE_ENGINES, type SqliteEngine } from '../worker/sqlite-task.js';
import { sqliteRead, sqliteTools } from '../sqlite-tools.js';

const sandbox = vi.hoisted(() => ({ root: '', restricted: false }));

vi.mock('../../lib/worktree-paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/worktree-paths.js')>('../../lib/worktree-paths.js');
  return { ...actual, validateWorkingDirectory: vi.fn(() => sandbox.root) };
});

vi.mock('../../lib/security-config.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/security-config.js')>('../../lib/security-config.js');
  return { ...actual, isToolPathRestricted: vi.fn(() => sandbox.restricted) };
});

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

// node:sqlite is skipped where Node has no built-in SQLite. better-sqlite3 is a dependency: it must load, so it never skips.
const engineTest = (engine: SqliteEngine) => (engine === 'node:sqlite' && !isEngineAvailable(engine) ? it.skip : it);

let base: string;
let usersDb: string;
let bigDb: string;
let outsideDb: string;

function textOf(result: { content: Array<{ type: 'text'; text: string }> }): string {
  return result.content.map((block) => block.text).join('\n');
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

beforeAll(() => {
  // The worker bundle is built from the current sources on every run, so a stale bridge/tool-worker.cjs never answers.
  execFileSync(process.execPath, ['scripts/build-tool-worker.mjs'], { cwd: REPO_ROOT, stdio: 'pipe', timeout: 60_000 });

  base = realpathSync(mkdtempSync(join(tmpdir(), 'omc-sqlite-tools-')));
  sandbox.root = join(base, 'project');
  mkdirSync(sandbox.root);
  usersDb = join(sandbox.root, 'users.db');
  const db = new Database(usersDb);
  db.exec(
    'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); ' +
      "INSERT INTO users (name) VALUES ('ann'), ('bob'), ('cy');",
  );
  db.close();

  bigDb = join(sandbox.root, 'big.db');
  const big = new Database(bigDb);
  big.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT);');
  const insert = big.prepare('INSERT INTO big (name) VALUES (?)');
  for (let i = 0; i < 1100; i++) insert.run('x'.repeat(60));
  big.close();

  outsideDb = join(base, 'outside.db');
  const outside = new Database(outsideDb);
  outside.exec('CREATE TABLE secret (v TEXT); INSERT INTO secret VALUES (\'s\');');
  outside.close();
}, 60_000);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('sqlite_read wiring', () => {
  it('is registered only when the sqlite group is enabled, and is read-only', () => {
    expect(buildOptInTools({})).toEqual([]);
    const tools = buildOptInTools({ OMC_ENABLE_TOOLS: 'sqlite' });
    expect(tools.map((tool) => tool.name)).toEqual(['sqlite_read']);
    expect(tools[0].annotations).toEqual({ readOnlyHint: true });
    expect(buildOptInTools({ OMC_ENABLE_TOOLS: 'sqlite', OMC_DISABLE_TOOLS: 'sqlite' })).toEqual([]);
  });

  it('exports the one tool', () => {
    expect(sqliteTools.map((tool) => tool.name)).toEqual(['sqlite_read']);
  });
});

describe('sqlite_read reads', () => {
  it('lists the tables with their row counts when no table is named', async () => {
    const result = await sqliteRead({ path: usersDb });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('users (3 rows)');
  });

  describe.each(SQLITE_ENGINES)('on the %s engine', (engine) => {
    engineTest(engine)('lists the tables', async () => {
      const result = await sqliteRead({ path: usersDb }, { engines: [engine] });
      expect(textOf(result)).toContain('users');
      expect(textOf(result)).toContain('3');
    });
  });

  it('returns the one row that matches where, order and limit', async () => {
    const result = await sqliteRead({ path: usersDb, table: 'users', where: 'id > 1', order: 'id:desc', limit: 1 });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('| 3 | cy |');
    expect(textOf(result)).not.toContain('| 2 | bob |');
  });

  it('returns the row with the given primary key', async () => {
    const result = await sqliteRead({ path: usersDb, table: 'users', key: '2' });
    expect(textOf(result)).toContain('id: 2');
    expect(textOf(result)).toContain('name: bob');
  });

  it('answers a missing key with a plain message, not an error', async () => {
    const result = await sqliteRead({ path: usersDb, table: 'users', key: '99' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('No row with key 99');
  });

  it('runs a raw SELECT with a final semicolon', async () => {
    const result = await sqliteRead({ path: usersDb, query: 'SELECT name FROM users ORDER BY id;' });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain('ann');
  });

  it('caps a long result to 16 KB and says how many bytes were cut', async () => {
    const result = await sqliteRead({ path: bigDb, query: 'SELECT id, name FROM big' });
    const text = textOf(result);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(16 * 1024);
    expect(text).toMatch(/\d+ bytes cut/);
  });

  it('reports a byte-budget cut at the number of rows returned, not at the row cap', async () => {
    const path = join(sandbox.root, 'byte-budget.db');
    const db = new Database(path);
    db.exec('CREATE TABLE big (id INTEGER PRIMARY KEY, data BLOB);');
    const insert = db.prepare('INSERT INTO big (data) VALUES (?)');
    const blob = Buffer.alloc(512 * 1024, 7);
    for (let index = 0; index < 3; index += 1) insert.run(blob);
    db.close();
    const result = await sqliteRead({ path, query: 'SELECT data FROM big' });
    const text = textOf(result);
    expect(text).toContain('[results cut at 2 rows]');
    expect(text).not.toContain('[results cut at 1000 rows]');
  });

  it('frames the result as untrusted data', async () => {
    const result = await sqliteRead({ path: usersDb });
    expect(textOf(result)).toContain('--- UNTRUSTED CLI RESPONSE (sqlite_read');
  });
});

describe.each(SQLITE_ENGINES)('sqlite_read refusals on the %s engine', (engine) => {
  const run = engineTest(engine);
  const engines = [engine];

  run('refuses a query that writes before the engine sees it, and keeps the rows', async () => {
    const before = sha256(usersDb);
    const result = await sqliteRead({ path: usersDb, query: 'SELECT name FROM users; DROP TABLE users' }, { engines });
    expect(result.isError).toBe(true);
    const deleted = await sqliteRead({ path: usersDb, query: 'DELETE FROM users' }, { engines });
    expect(deleted.isError).toBe(true);
    expect(sha256(usersDb)).toBe(before);
  });

  run('refuses a comment inside a raw query', async () => {
    const result = await sqliteRead({ path: usersDb, query: 'SELECT 1 /* x */' }, { engines });
    expect(result.isError).toBe(true);
  });

  run('refuses a UNION inside where', async () => {
    const result = await sqliteRead({ path: usersDb, table: 'users', where: '1=1 UNION SELECT 1' }, { engines });
    expect(result.isError).toBe(true);
  });

  run('refuses a text file that has a .db name', async () => {
    const fake = join(sandbox.root, 'fake.db');
    writeFileSync(fake, 'plain text, not a database');
    const result = await sqliteRead({ path: fake }, { engines });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('SQLite format 3');
  });

  run('refuses a path outside the project root when tool paths are restricted', async () => {
    sandbox.restricted = true;
    try {
      const result = await sqliteRead({ path: outsideDb }, { engines });
      expect(result.isError).toBe(true);
    } finally {
      sandbox.restricted = false;
    }
  });
});

describe('sqlite_read limits and bad input', () => {
  it('stops a query that never ends at the time limit, and the next call still answers', async () => {
    // The recursion has no end. The database work runs in a child process that is killed at the limit. That the call
    // settles only after the process has exited is checked in run-in-worker.test.ts; here the elapsed time bounds the run.
    const endless =
      'SELECT count(*) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x FROM c)';
    const started = Date.now();
    const result = await sqliteRead({ path: usersDb, query: endless }, { timeoutMs: 2000 });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(20_000);
    const next = await sqliteRead({ path: usersDb });
    expect(next.isError).toBeFalsy();
  }, 40_000);

  it('refuses a limit that is not a positive integer, and accepts a limit above 500', async () => {
    expect((await sqliteRead({ path: usersDb, table: 'users', limit: 0 })).isError).toBe(true);
    expect((await sqliteRead({ path: usersDb, table: 'users', limit: 1.5 })).isError).toBe(true);
    const clamped = await sqliteRead({ path: usersDb, table: 'users', limit: 100000 });
    expect(clamped.isError).toBeFalsy();
  });

  it('refuses table options combined with a raw query', async () => {
    const result = await sqliteRead({ path: usersDb, query: 'SELECT 1', table: 'users' });
    expect(result.isError).toBe(true);
  });

  it('refuses where without a table', async () => {
    const result = await sqliteRead({ path: usersDb, where: 'id > 1' });
    expect(result.isError).toBe(true);
  });

  it('refuses input that does not match the schema', async () => {
    const result = await sqliteRead({ table: 'users' });
    expect(result.isError).toBe(true);
  });

  it('refuses a table name longer than 120 characters', async () => {
    const result = await sqliteRead({ path: usersDb, table: 'x'.repeat(121) });
    expect(result.isError).toBe(true);
  });

  it('refuses a missing file', async () => {
    const result = await sqliteRead({ path: join(sandbox.root, 'missing.db') });
    expect(result.isError).toBe(true);
  });
});

describe('sqlite_read engines', () => {
  const itWithoutNodeSqlite = isEngineAvailable('node:sqlite') ? it.skip : it;

  itWithoutNodeSqlite('reports both engines unavailable with the install advice, and the server answers the next call', async () => {
    const saved = process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
    process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = '1';
    try {
      const result = await sqliteRead({ path: usersDb });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('npm rebuild better-sqlite3');
    } finally {
      if (saved === undefined) delete process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE;
      else process.env.OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE = saved;
    }
    const next = await sqliteRead({ path: usersDb });
    expect(next.isError).toBeFalsy();
  });
});
