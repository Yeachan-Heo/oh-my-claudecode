import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Node 22 ships node:sqlite. On Node 22 and later these tests run and fail when node:sqlite does not load; they are skipped
// only below Node 22, where the fallback does not exist. The switch is the test seam that makes better-sqlite3 fail to load.
const MUST_LOAD_NODE_SQLITE = Number(process.versions.node.split('.')[0]) >= 22;
const ENGINE_URL = new URL('../../scripts/lib/sqlite-engine.mjs', import.meta.url).href;
const BETTER_SQLITE3_FAILURE = 'OMC_TEST_BETTER_SQLITE3_LOAD_FAILURE';

// A separate process that opens the file on node:sqlite, then writes. It prints `ready` after the open, so the parent can
// take the write lock before the insert starts. Exit 3 means the forced engine did not load.
const WRITER = `
const { loadSqliteEngine } = await import(process.env.OMC_SQLITE_ENGINE_URL);
const loaded = loadSqliteEngine();
if (loaded.engine !== 'node:sqlite') {
  process.stderr.write(String(loaded.reason));
  process.exit(3);
}
const db = new loaded.Database(process.env.OMC_SQLITE_FILE);
process.stdout.write('ready\\n');
db.prepare("INSERT INTO t (v) VALUES ('child')").run();
db.close();
`;

const savedFailureSeam = process.env[BETTER_SQLITE3_FAILURE];
let tempDir = '';

async function loadWithoutBetterSqlite3() {
  process.env[BETTER_SQLITE3_FAILURE] = '1';
  vi.resetModules();
  return await import('../../scripts/lib/sqlite-engine.mjs');
}

function spawnWriter(file: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', WRITER], {
    env: { ...process.env, [BETTER_SQLITE3_FAILURE]: '1', OMC_SQLITE_ENGINE_URL: ENGINE_URL, OMC_SQLITE_FILE: file },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      if (String(chunk).includes('ready')) resolve();
    });
    child.once('exit', (code) => reject(new Error(`writer exited before ready (${code}): ${stderr}`)));
  });
  const exited = new Promise<number>((resolve) => {
    child.once('exit', (code) => resolve(code ?? -1));
  });
  return { ready, exited, stderr: () => stderr };
}

afterEach(() => {
  if (savedFailureSeam === undefined) delete process.env[BETTER_SQLITE3_FAILURE];
  else process.env[BETTER_SQLITE3_FAILURE] = savedFailureSeam;
  vi.resetModules();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = '';
});

describe.skipIf(!MUST_LOAD_NODE_SQLITE)('node:sqlite fallback (Node 22+)', () => {
  it('opens the engine on node:sqlite when better-sqlite3 does not load', async () => {
    const engine = await loadWithoutBetterSqlite3();
    const loaded = engine.loadSqliteEngine();
    expect(loaded.engine, String(loaded.reason)).toBe('node:sqlite');
    expect(loaded.Database).not.toBeNull();
  });

  it('runs the FTS store on node:sqlite', async () => {
    await loadWithoutBetterSqlite3();
    const { openFtsDatabase } = await import('../lib/fts-store.js');
    tempDir = mkdtempSync(join(tmpdir(), 'omc-sqlite-fallback-'));
    const fts = openFtsDatabase(join(tempDir, 'fts.db'), 'DELETE');
    const db = fts.db;
    try {
      db.exec("CREATE VIRTUAL TABLE docs USING fts5(text, tokenize = 'trigram')");
      db.prepare('INSERT INTO docs (text) VALUES (?)').run('sqlite fallback phrase');
      const rows = db.prepare('SELECT text FROM docs WHERE docs MATCH ?').all('fallback');
      expect(rows).toEqual([{ text: 'sqlite fallback phrase' }]);
    } finally {
      fts.close();
    }
  });

  it('waits for a writer that holds the lock, as better-sqlite3 does by default', async () => {
    const engine = await loadWithoutBetterSqlite3();
    const { Database } = engine.loadSqliteEngine();
    if (Database === null) throw new Error('node:sqlite engine did not load');
    tempDir = mkdtempSync(join(tmpdir(), 'omc-sqlite-busy-'));
    const file = join(tempDir, 'busy.db');
    const holder = new Database(file);
    try {
      holder.exec('CREATE TABLE t (v TEXT)');
      holder.exec('BEGIN IMMEDIATE');
      const writer = spawnWriter(file);
      await writer.ready;
      // The writer has opened the file and is about to insert while this lock is held. Without a busy timeout it fails now.
      await new Promise((resolve) => setTimeout(resolve, 300));
      holder.exec('COMMIT');
      expect(await writer.exited, writer.stderr()).toBe(0);
      expect(holder.prepare('SELECT v FROM t').all()).toEqual([{ v: 'child' }]);
    } finally {
      holder.close();
    }
  });
});
